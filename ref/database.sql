-- DB Console schema snapshot
-- Generated: 2027-01-01T00:23:34.626Z
-- Source: scripts/dump-schema.js
-- Fingerprint: sha256:a7ddc960392f986076ed624271fbd2da
-- Contains schema only (no data, no database identifier).

SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO";
START TRANSACTION;
SET time_zone = "+00:00";
SET FOREIGN_KEY_CHECKS = 0;

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!40101 SET NAMES utf8mb4 */;

-- --------------------------------------------------------

--
-- Table structure for table `admin_audit_log`
--

DROP TABLE IF EXISTS `admin_audit_log`;
CREATE TABLE `admin_audit_log` (
  `id` bigint NOT NULL,
  `tool` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'db_console, api_tester, ...',
  `user_id` int DEFAULT NULL,
  `username` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `route` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `method` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'success/error/rejected_not_su/rejected_rate_limit/...',
  `error_message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `duration_ms` int DEFAULT NULL,
  `ip_address` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `details` json DEFAULT NULL COMMENT 'tool-specific fields (query_text/read_only_mode/row_count for db_console)',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `admin_saved_queries`
--

DROP TABLE IF EXISTS `admin_saved_queries`;
CREATE TABLE `admin_saved_queries` (
  `id` int NOT NULL,
  `user_id` int NOT NULL,
  `name` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `query_text` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `ai_calls`
--

DROP TABLE IF EXISTS `ai_calls`;
CREATE TABLE `ai_calls` (
  `id` int NOT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `prompt_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `prompt_version` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `model` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `mode` enum('sync','async') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'sync',
  `output_type` enum('text','json','html') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'text',
  `consumer_ref` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `status` enum('ok','error','timeout') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `input_tokens` int DEFAULT NULL,
  `output_tokens` int DEFAULT NULL,
  `cost_cents` decimal(10,4) DEFAULT NULL,
  `latency_ms` int DEFAULT NULL,
  `request_excerpt` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `response` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `ai_change_log`
--

DROP TABLE IF EXISTS `ai_change_log`;
CREATE TABLE `ai_change_log` (
  `id` int NOT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `source_message_id` varchar(190) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `ai_call_id` int DEFAULT NULL,
  `court_ai_log_id` int DEFAULT NULL,
  `entity_type` enum('case','appt','event','workflow') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `entity_id` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `field` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `old_value` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `new_value` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `dry_run` tinyint(1) NOT NULL DEFAULT '0',
  `undone_at` datetime DEFAULT NULL,
  `undone_by` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `ai_match_sets`
--

DROP TABLE IF EXISTS `ai_match_sets`;
CREATE TABLE `ai_match_sets` (
  `id` int unsigned NOT NULL,
  `set_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `prompt_preamble` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `version` int unsigned NOT NULL DEFAULT '1',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `ai_match_types`
--

DROP TABLE IF EXISTS `ai_match_types`;
CREATE TABLE `ai_match_types` (
  `id` int unsigned NOT NULL,
  `set_id` int unsigned NOT NULL,
  `type_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `disposition` enum('act','ignore','out_of_scope') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'ignore',
  `item_type` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `verb` enum('scheduled','rescheduled','cancelled','occurred','status_changed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `subject_match` json DEFAULT NULL,
  `recognition_hints` json DEFAULT NULL,
  `fields` json DEFAULT NULL,
  `collapse_same_date` tinyint(1) NOT NULL DEFAULT '0',
  `workflow_id` int DEFAULT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `notes` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `alert_state`
--

DROP TABLE IF EXISTS `alert_state`;
CREATE TABLE `alert_state` (
  `group_key` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `first_seen` datetime NOT NULL,
  `last_seen` datetime NOT NULL,
  `last_alerted_at` datetime DEFAULT NULL,
  `occurrence_count` int NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `api_keys`
--

DROP TABLE IF EXISTS `api_keys`;
CREATE TABLE `api_keys` (
  `id` int NOT NULL,
  `label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `key_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `key_prefix` varchar(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `created_by` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_used_at` timestamp NULL DEFAULT NULL,
  `revoked_at` timestamp NULL DEFAULT NULL,
  `expires_at` datetime DEFAULT NULL COMMENT 'NULL = non-expiring (legacy and infrastructure keys); checked at lookup',
  `scopes` json DEFAULT NULL COMMENT 'Key scopes (access-control B1): NULL = legacy full surface; else a JSON array of scope strings — surface (sql.ro, scratch, alert, temp.*), route:/<path>, or a capability name. Vocabulary: lib/capabilities.js KEY_SCOPES.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `api_saved_requests`
--

DROP TABLE IF EXISTS `api_saved_requests`;
CREATE TABLE `api_saved_requests` (
  `id` int NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `method` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'GET',
  `url` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `headers` json DEFAULT NULL COMMENT '{"Header-Name":"value", ...}',
  `body` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'raw body string (JSON or otherwise)',
  `content_type` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `credential_id` int DEFAULT NULL COMMENT 'FK-by-convention to credentials.id; resolved at send time',
  `follow_redirects` tinyint(1) NOT NULL DEFAULT '1',
  `notes` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `sort_order` int NOT NULL DEFAULT '0',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `app_settings`
--

DROP TABLE IF EXISTS `app_settings`;
CREATE TABLE `app_settings` (
  `key` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The setting''s name; the primary key. utf8mb4_general_ci PAD SPACE: a lookup ignores case and trailing spaces (WHERE `key` = ''Firm_Name '' reads the firm_name row), and two keys that differ only so cannot coexist. lib/settingsRegistry.js matches keys exactly, so code that judges a key by name compares the row''s own key with it byte for byte (routes/api.appSettings.js, set_setting / get_setting).',
  `value` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `is_secret` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'never returned by any settings API',
  `is_editable` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'UNREGISTERED rows only (keys not in lib/settingsRegistry.js, the automation variables): 1 = listed and editable in YisraCase Config, Firm tab, Automation variables; 0 = served by no settings API. Ignored for a registered key: its edit posture comes from the registry.',
  `category` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'UNREGISTERED rows only: the grouping shown with an automation variable. A registered key takes its section from lib/settingsRegistry.js; this column is ignored for it.',
  `label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'UNREGISTERED rows only: display label (blank = the key). Registered keys take theirs from lib/settingsRegistry.js.',
  `description` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'UNREGISTERED rows only: the operator hint. Registered keys take theirs from lib/settingsRegistry.js.',
  `type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'UNREGISTERED rows only: the validator type (string, template, number, bool, email, csv, phone, url, json, json_array, date; anything else is stored verbatim). A registered key validates by its lib/settingsRegistry.js type.',
  `sort_order` int DEFAULT NULL COMMENT 'UNREGISTERED rows only: the order among the automation variables. Registered keys take theirs from lib/settingsRegistry.js.',
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Key / value settings. lib/settingsRegistry.js owns every key the code reads (kind, editor home, type, label, edit posture); for those rows only key, value, is_secret and updated_at carry meaning. The metadata columns describe UNREGISTERED rows: the automation variables created in YisraCase Config, Firm tab. Value history: app_settings_versions.';

-- --------------------------------------------------------

--
-- Table structure for table `app_settings_versions`
--

DROP TABLE IF EXISTS `app_settings_versions`;
CREATE TABLE `app_settings_versions` (
  `id` int unsigned NOT NULL,
  `setting_key` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'app_settings.key the change was to (no foreign key: the history outlives a deleted row)',
  `old_value` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'The value before this change; NULL = there was no row (a create, or the first write of a registered key) or it held NULL. Restore puts this back (NULL as an empty string).',
  `new_value` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'The value this change stored.',
  `changed_by` tinyint DEFAULT NULL COMMENT 'users.user of the staff JWT that made the change; NULL = a machine key (x-api-key)',
  `changed_via` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'ui (staff PUT) | api_key (machine PUT) | create (POST) | restore. App-validated.',
  `changed_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When the change was made.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Change history of app_settings values: one row per value change made through routes/api.appSettings.js (PUT, POST create, restore), services/closedDaysService.js save (Availability Manager) or services/mcpOauthService.js writeSetting (the AI connections page), written in the same transaction as the change; none when a save left the value unchanged. Never holds a secret: those writers never write one. Writes made elsewhere (automation set_setting / update_db, runtime state, key rotation, the SU db console) are not recorded.';

-- --------------------------------------------------------

--
-- Table structure for table `appts`
--

DROP TABLE IF EXISTS `appts`;
CREATE TABLE `appts` (
  `appt_id` int NOT NULL,
  `appt_client_id` int DEFAULT NULL,
  `appt_case_id` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `appt_link_type` enum('case','contact','case_number') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'A3a anchor form. Derived by apptService (create + PATCH rewrites); NULL = unlinked (held slot) or pre-backfill. case_number = docket-anchored, resolves query-side.',
  `appt_link_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Anchor id for appt_link_type: case_id | contact_id | docket (either form). Derived, never PATCHed directly.',
  `appt_type` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `type_key` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'U2: calendar_item_types.type_key (by value, no FK). NULL = appt_type NULL, unresolved, or pre-backfill.',
  `appt_length` smallint DEFAULT NULL COMMENT 'minutes; smallint since 2026-10-28 — was signed tinyint, relaxed sql_mode clamped >127 to 127 silently',
  `appt_form` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `appt_status` enum('Attended','No Show','Rescheduled','Canceled','Scheduled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `appt_date` datetime NOT NULL COMMENT 'Firm-local NAIVE datetime (America/Detroit). Pool runs UTC — use CONVERT_TZ/DATE_FORMAT, Luxon server-side',
  `appt_date_utc` datetime DEFAULT NULL,
  `appt_gcal` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `appt_ref_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `appt_note` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `appt_platform` enum('telephone','Zoom','in-person') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `appt_create_date` datetime DEFAULT NULL,
  `appt_with` tinyint DEFAULT '1',
  `appt_end` datetime GENERATED ALWAYS AS ((`appt_date` + interval `appt_length` minute)) STORED,
  `appt_gcal_user` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'provider-calendar event id',
  `appt_source` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'booking view source_tag',
  `appt_manage_token` char(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'client manage-link token (/m/<t>); 22-char base62 via lib/token, legacy 32-hex; _bin: case-sensitive bearer',
  `appt_view_id` int unsigned DEFAULT NULL COMMENT 'booking_views.id this appt was booked/rebooked through',
  `rescheduled_from_appt_id` int DEFAULT NULL COMMENT 'E0a atom: the appt this row replaced (reschedule or manage-page rebook). NULL = original booking, or pre-2026-08-27 row (not backfilled). No FK by convention (appts carries none).',
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this appointment belongs to; NULL = the firm. STAMPED at create (from booking_views.brand_id, or set by staff) and carried to a reschedule successor; never derived through appt_view_id. No FK: brands are deactivated, never deleted',
  `appt_intake` json DEFAULT NULL COMMENT 'Leads L2a + L2b: what the booking page asked and showed, AS SHOWN when this appointment was booked: {v, view_id, view_slug, questions: [{id, label, type, required, options?, answer}], typed_phone?, consent?}. A snapshot: never re-read from booking_views, never edited. typed_phone = the number typed by a visitor matched to the contact by email (not the contact''s). consent (L2b) = the view''s text-message consent as shown, the evidence: {mode notice | required, text, ticked? (required only), view_id, host, ip, user_agent, at (ISO, UTC)}; the ledger event is comm_consent_events source web_form. NULL = nothing to record: not booked on a public page, a page that asked nothing and showed no consent wording (and no such number), or before L2a; a reschedule successor has none. Visitor-typed TEXT and the firm''s wording: show as text only',
  `appt_attribution` json DEFAULT NULL COMMENT 'Leads L3c: the visit this appointment was booked on, copied at booking from the page_visits row the booking page named: {v, visit_id, visited_at (ISO, UTC), host, src, utm_source, utm_medium, utm_campaign, ref_host, ad}; a value the visit did not have is null. Written by apptService.createAppt in the appointment''s own transaction, together with page_visits.appt_id of that row: one visit names one appointment, and visit_id is the row whose appt_id is this appointment. A copy: never re-read, never edited; never the visit''s token or its visitor_day_hash. NULL = none: not booked on a public page, a page that named no visit or one not usable (another view''s, older than a day, already taken by another booking), or before L3c; a reschedule successor has none (the first appointment keeps it). appt_source is separate and unchanged. Values a visitor''s address supplied: show as text only'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `availability_blocks`
--

DROP TABLE IF EXISTS `availability_blocks`;
CREATE TABLE `availability_blocks` (
  `id` int unsigned NOT NULL,
  `user` tinyint NOT NULL,
  `block_start` datetime NOT NULL,
  `block_end` datetime NOT NULL,
  `reason` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `billing_charges`
--

DROP TABLE IF EXISTS `billing_charges`;
CREATE TABLE `billing_charges` (
  `charge_id` bigint unsigned NOT NULL,
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id (by convention, no FK). The writer checks the case exists: a longer value would be cut to 20 characters silently',
  `payer_contact_id` int unsigned NOT NULL COMMENT 'contacts.contact_id of who owes it (by convention, no FK)',
  `invoice_id` bigint unsigned DEFAULT NULL COMMENT 'The invoice it is on, if any. The one column that may change after posting',
  `item_id` int unsigned DEFAULT NULL COMMENT 'The catalog item it was made from, if any; kind, description and amount are copied here and do not follow later catalog edits',
  `kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'service | expense | fee | adjustment | tax (CHECK). An adjustment may be negative (a discount line)',
  `description` varchar(500) COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `quantity` decimal(12,4) NOT NULL DEFAULT '1.0000' COMMENT 'Units, or hours for a time entry',
  `unit_amount_minor` bigint DEFAULT NULL COMMENT 'Price per unit or per hour in minor units; NULL for a flat amount',
  `amount_minor` bigint NOT NULL COMMENT 'What is owed for this line in minor units, already rounded; posting writes exactly this to the ledger. Zero is allowed (a no-charge line) and then posting writes no ledger entry',
  `currency` char(3) COLLATE utf8mb4_general_ci NOT NULL,
  `charge_date` date NOT NULL COMMENT 'The date of the work or cost, firm-local',
  `posted_at` datetime DEFAULT NULL COMMENT 'UTC. NULL = a draft, not owed and freely editable. Once set the row is fixed (triggers), invoice_id excepted: a correction is a reversing ledger entry and a new charge',
  `staff_user` int DEFAULT NULL COMMENT 'users.user who did the work, for a time entry',
  `duration_minutes` int DEFAULT NULL COMMENT 'Minutes worked, for a time entry; quantity carries the billed hours',
  `attributes` json DEFAULT NULL COMMENT 'Copied from the item and added to by the tenant; what the tenant''s collection rules read',
  `source` varchar(30) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  `external_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The charge''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  `external_rev` smallint unsigned NOT NULL DEFAULT '0' COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  `created_by` int DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `ck_billing_charges_case` CHECK (((`case_id` is null) or (`case_id` <> _utf8mb4''))),
  CONSTRAINT `ck_billing_charges_currency` CHECK (regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')),
  CONSTRAINT `ck_billing_charges_date` CHECK ((`charge_date` >= _utf8mb4'2000-01-01')),
  CONSTRAINT `ck_billing_charges_kind` CHECK ((cast(`kind` as char charset binary) in (_utf8mb4'service',_utf8mb4'expense',_utf8mb4'fee',_utf8mb4'adjustment',_utf8mb4'tax'))),
  CONSTRAINT `ck_billing_charges_payer` CHECK ((`payer_contact_id` > 0)),
  CONSTRAINT `ck_billing_charges_posted` CHECK (((`posted_at` is null) or (`posted_at` >= _utf8mb4'2000-01-01')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Something owed, or a draft of it. A charge is owed from the moment it is posted, which writes its billing_ledger entry in the same transaction';

--
-- Triggers for table `billing_charges`
--
DELIMITER $$
CREATE TRIGGER `billing_charges_posted_no_delete` BEFORE DELETE ON `billing_charges` FOR EACH ROW BEGIN
  IF OLD.posted_at IS NOT NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a posted charge is fixed: reverse it in billing_ledger';
  END IF;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `billing_charges_posted_no_update` BEFORE UPDATE ON `billing_charges` FOR EACH ROW BEGIN
  IF OLD.posted_at IS NOT NULL AND NOT (
        NEW.charge_id = OLD.charge_id
    AND CAST(NEW.case_id AS BINARY) <=> CAST(OLD.case_id AS BINARY)
    AND NEW.payer_contact_id = OLD.payer_contact_id
    AND NEW.item_id <=> OLD.item_id
    AND CAST(NEW.kind AS BINARY) = CAST(OLD.kind AS BINARY)
    AND CAST(NEW.description AS BINARY) <=> CAST(OLD.description AS BINARY)
    AND NEW.quantity = OLD.quantity
    AND NEW.unit_amount_minor <=> OLD.unit_amount_minor
    AND NEW.amount_minor = OLD.amount_minor
    AND CAST(NEW.currency AS BINARY) = CAST(OLD.currency AS BINARY)
    AND NEW.charge_date = OLD.charge_date
    AND NEW.posted_at <=> OLD.posted_at
    AND NEW.staff_user <=> OLD.staff_user
    AND NEW.duration_minutes <=> OLD.duration_minutes
    AND NEW.attributes <=> OLD.attributes
    AND CAST(NEW.source AS BINARY) = CAST(OLD.source AS BINARY)
    AND NEW.external_id <=> OLD.external_id
    AND NEW.external_rev = OLD.external_rev
    AND NEW.created_by <=> OLD.created_by
    AND NEW.created_at = OLD.created_at
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a posted charge is fixed (only its invoice may change): reverse it in billing_ledger';
  END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `billing_funds`
--

DROP TABLE IF EXISTS `billing_funds`;
CREATE TABLE `billing_funds` (
  `fund_id` int unsigned NOT NULL,
  `code` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Stable short name used by configuration and automations; unique',
  `label` varchar(120) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'What staff see',
  `kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'operating | trust | other (CHECK). trust: money in it is the client''s until it is applied. Cannot change once a payment or ledger entry names the fund (trigger)',
  `legal_entity` varchar(160) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'The legal owner of the destination account when it is not the firm itself',
  `currency` char(3) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'ISO 4217 code of the account, upper case (CHECK). Cannot change once the fund is used (trigger)',
  `attributes` json DEFAULT NULL COMMENT 'Tenant- and driver-defined facts about the destination (a processor account id, an imported system''s id)',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `ck_billing_funds_code` CHECK ((`code` <> _utf8mb4'')),
  CONSTRAINT `ck_billing_funds_currency` CHECK (regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')),
  CONSTRAINT `ck_billing_funds_kind` CHECK ((cast(`kind` as char charset binary) in (_utf8mb4'operating',_utf8mb4'trust',_utf8mb4'other')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Where money lands: the firm''s own record of a destination account. Named on every payment; there is no default fund';

--
-- Triggers for table `billing_funds`
--
DELIMITER $$
CREATE TRIGGER `billing_funds_used_update` BEFORE UPDATE ON `billing_funds` FOR EACH ROW BEGIN
  IF NOT (NEW.fund_id = OLD.fund_id AND CAST(NEW.kind AS BINARY) = CAST(OLD.kind AS BINARY) AND CAST(NEW.currency AS BINARY) = CAST(OLD.currency AS BINARY))
     AND (EXISTS (SELECT 1 FROM billing_payments WHERE fund_id = OLD.fund_id)
       OR EXISTS (SELECT 1 FROM billing_ledger WHERE fund_id = OLD.fund_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a fund that holds money history keeps its kind and currency';
  END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `billing_invoices`
--

DROP TABLE IF EXISTS `billing_invoices`;
CREATE TABLE `billing_invoices` (
  `invoice_id` bigint unsigned NOT NULL,
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id (by convention, no FK); NULL for an invoice not tied to a case. The writer checks the case exists: a longer value would be cut to 20 characters silently',
  `payer_contact_id` int unsigned NOT NULL COMMENT 'contacts.contact_id of who owes it (by convention, no FK); not always the client',
  `number` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'The number printed on the document; unique; NULL until issued',
  `state` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'draft | issued | void (CHECK). Paid and overdue are derived from the ledger and due_date, never stored',
  `issued_date` date DEFAULT NULL,
  `due_date` date DEFAULT NULL,
  `currency` char(3) COLLATE utf8mb4_general_ci NOT NULL,
  `attributes` json DEFAULT NULL,
  `source` varchar(30) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  `external_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The invoice''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  `external_rev` smallint unsigned NOT NULL DEFAULT '0' COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  `created_by` int DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `ck_billing_invoices_case` CHECK (((`case_id` is null) or (`case_id` <> _utf8mb4''))),
  CONSTRAINT `ck_billing_invoices_currency` CHECK (regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')),
  CONSTRAINT `ck_billing_invoices_dates` CHECK ((((`issued_date` is null) or (`issued_date` >= _utf8mb4'2000-01-01')) and ((`due_date` is null) or (`due_date` >= _utf8mb4'2000-01-01')))),
  CONSTRAINT `ck_billing_invoices_payer` CHECK ((`payer_contact_id` > 0)),
  CONSTRAINT `ck_billing_invoices_state` CHECK ((cast(`state` as char charset binary) in (_utf8mb4'draft',_utf8mb4'issued',_utf8mb4'void')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='A document that lists charges. It holds no amounts: its total and what is still due are sums over its charges and the ledger. A charge may be put on an invoice after it is posted';

-- --------------------------------------------------------

--
-- Table structure for table `billing_items`
--

DROP TABLE IF EXISTS `billing_items`;
CREATE TABLE `billing_items` (
  `item_id` int unsigned NOT NULL,
  `code` varchar(60) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Stable short name; unique',
  `label` varchar(160) COLLATE utf8mb4_general_ci NOT NULL,
  `kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'service | expense | fee | adjustment | tax (CHECK); copied to a charge made from the item',
  `pricing` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'flat | hourly | unit (CHECK)',
  `default_amount_minor` bigint DEFAULT NULL COMMENT 'Default price in minor units: the whole amount for flat, the rate per hour or per unit otherwise. NULL = entered each time',
  `currency` char(3) COLLATE utf8mb4_general_ci NOT NULL,
  `default_fund_id` int unsigned DEFAULT NULL COMMENT 'billing_funds.fund_id a payment for this item is expected to land in; a suggestion, never applied silently',
  `attributes` json DEFAULT NULL COMMENT 'Tenant-defined facts the tenant''s rules read (for a bankruptcy firm, whether a fee is pre- or post-petition). The engine gives them no meaning',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `ck_billing_items_code` CHECK ((`code` <> _utf8mb4'')),
  CONSTRAINT `ck_billing_items_currency` CHECK (regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')),
  CONSTRAINT `ck_billing_items_kind` CHECK ((cast(`kind` as char charset binary) in (_utf8mb4'service',_utf8mb4'expense',_utf8mb4'fee',_utf8mb4'adjustment',_utf8mb4'tax'))),
  CONSTRAINT `ck_billing_items_pricing` CHECK ((cast(`pricing` as char charset binary) in (_utf8mb4'flat',_utf8mb4'hourly',_utf8mb4'unit')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The catalog: what the firm sells or passes on. Data, never code: no fee name or amount lives in the application';

-- --------------------------------------------------------

--
-- Table structure for table `billing_ledger`
--

DROP TABLE IF EXISTS `billing_ledger`;
CREATE TABLE `billing_ledger` (
  `entry_id` bigint unsigned NOT NULL,
  `entry_type` varchar(30) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'charge | payment | refund | chargeback | credit | writeoff | transfer | reversal, lower case (CHECK). Each type has its sign and account (CHECKs): credit and writeoff lower the receivable; refund and chargeback name their payment and fund and raise the receivable or lower what is held',
  `account` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'receivable | held (CHECK). receivable: what is owed to the firm. held: money received and not yet applied to anything owed (a deposit, trust money, an overpayment); it is still the payer''s. What a case owes is the sum of its receivable entries only',
  `payer_contact_id` int unsigned NOT NULL COMMENT 'contacts.contact_id whose balance this changes (by convention, no FK)',
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id whose balance this changes (by convention, no FK); NULL = for the payer and no one case. The writer checks the case exists: a longer value would be cut to 20 characters silently, for good',
  `invoice_id` bigint unsigned DEFAULT NULL COMMENT 'The invoice it was applied to, when the application named one',
  `charge_id` bigint unsigned DEFAULT NULL COMMENT 'The charge it posts, or the charge a payment was applied to when the application named one. NULL on a receivable payment = applied to the case by the tenant''s allocation order',
  `posts_charge_id` bigint unsigned DEFAULT NULL COMMENT 'Set, equal to charge_id, on the one entry that posts a charge (type charge, or credit for a negative line). Unique: a charge is posted once',
  `payment_id` bigint unsigned DEFAULT NULL COMMENT 'The attempt that moved the money; required on a payment entry',
  `fund_id` int unsigned DEFAULT NULL COMMENT 'The fund the money is in; required on a payment entry and on every held entry',
  `amount_minor` bigint NOT NULL COMMENT 'Signed, in minor units, never zero. On receivable: positive raises what is owed to the firm, negative lowers it. On held: positive raises the money held for the payer',
  `currency` char(3) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Sums are taken per currency',
  `effective_date` date NOT NULL COMMENT 'The firm-local date the entry counts from',
  `reverses_entry_id` bigint unsigned DEFAULT NULL COMMENT 'Set exactly on a reversal: the entry it undoes. The reversal has the opposite amount and the same account, payer, case, fund, charge, invoice, payment and currency (trigger); an entry is reversed at most once (unique) and a reversal is not reversed',
  `group_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'Entries written as one operation share it: the two legs of a transfer, held money applied to a charge, one import run. It is how an operation is found and undone whole. utf8mb4_bin: an opaque token',
  `memo` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `attributes` json DEFAULT NULL,
  `source` varchar(30) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  `external_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The entry''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  `external_rev` smallint unsigned NOT NULL DEFAULT '0' COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  `created_by` int DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'UTC',
  CONSTRAINT `ck_billing_ledger_account` CHECK ((cast(`account` as char charset binary) in (_utf8mb4'receivable',_utf8mb4'held'))),
  CONSTRAINT `ck_billing_ledger_amount` CHECK ((`amount_minor` <> 0)),
  CONSTRAINT `ck_billing_ledger_case` CHECK (((`case_id` is null) or (`case_id` <> _utf8mb4''))),
  CONSTRAINT `ck_billing_ledger_charge` CHECK (((`entry_type` <> _utf8mb4'charge') or ((`amount_minor` > 0) and (`account` = _utf8mb4'receivable') and (`posts_charge_id` is not null)))),
  CONSTRAINT `ck_billing_ledger_credit` CHECK (((`entry_type` not in (_utf8mb4'credit',_utf8mb4'writeoff')) or ((`account` = _utf8mb4'receivable') and (`amount_minor` < 0)))),
  CONSTRAINT `ck_billing_ledger_currency` CHECK (regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')),
  CONSTRAINT `ck_billing_ledger_date` CHECK ((`effective_date` >= _utf8mb4'2000-01-01')),
  CONSTRAINT `ck_billing_ledger_held` CHECK (((`account` <> _utf8mb4'held') or (`fund_id` is not null))),
  CONSTRAINT `ck_billing_ledger_payer` CHECK ((`payer_contact_id` > 0)),
  CONSTRAINT `ck_billing_ledger_payment` CHECK (((`entry_type` <> _utf8mb4'payment') or ((`payment_id` is not null) and (`fund_id` is not null) and (((`account` = _utf8mb4'receivable') and (`amount_minor` < 0)) or ((`account` = _utf8mb4'held') and (`amount_minor` > 0)))))),
  CONSTRAINT `ck_billing_ledger_posts` CHECK (((`posts_charge_id` is null) or ((`posts_charge_id` = `charge_id`) and (`account` = _utf8mb4'receivable') and (`entry_type` in (_utf8mb4'charge',_utf8mb4'credit'))))),
  CONSTRAINT `ck_billing_ledger_refund` CHECK (((`entry_type` not in (_utf8mb4'refund',_utf8mb4'chargeback')) or ((`payment_id` is not null) and (`fund_id` is not null) and (((`account` = _utf8mb4'receivable') and (`amount_minor` > 0)) or ((`account` = _utf8mb4'held') and (`amount_minor` < 0)))))),
  CONSTRAINT `ck_billing_ledger_reversal` CHECK (((`entry_type` = _utf8mb4'reversal') = (`reverses_entry_id` is not null))),
  CONSTRAINT `ck_billing_ledger_type` CHECK ((cast(`entry_type` as char charset binary) in (_utf8mb4'charge',_utf8mb4'payment',_utf8mb4'refund',_utf8mb4'chargeback',_utf8mb4'credit',_utf8mb4'writeoff',_utf8mb4'transfer',_utf8mb4'reversal')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The only source of what is owed and what is held. Append-only: triggers refuse UPDATE and DELETE, and a correction is a new entry naming the one it reverses. TRUNCATE and DROP bypass triggers and are never run on it';

--
-- Triggers for table `billing_ledger`
--
DELIMITER $$
CREATE TRIGGER `billing_ledger_no_delete` BEFORE DELETE ON `billing_ledger` FOR EACH ROW BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'billing_ledger is append-only: write a reversing entry';
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `billing_ledger_no_update` BEFORE UPDATE ON `billing_ledger` FOR EACH ROW BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'billing_ledger is append-only: write a reversing entry';
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `billing_ledger_reversal_insert` BEFORE INSERT ON `billing_ledger` FOR EACH ROW BEGIN
  DECLARE n INT DEFAULT 0;
  IF NEW.reverses_entry_id IS NOT NULL THEN
    SELECT COUNT(*) INTO n FROM billing_ledger
     WHERE entry_id = NEW.reverses_entry_id
       AND entry_type <> 'reversal'
       AND amount_minor = -NEW.amount_minor
       AND account = NEW.account
       AND currency = NEW.currency
       AND payer_contact_id = NEW.payer_contact_id
       AND case_id <=> NEW.case_id
       AND fund_id <=> NEW.fund_id
       AND charge_id <=> NEW.charge_id
       AND invoice_id <=> NEW.invoice_id
       AND payment_id <=> NEW.payment_id;
    IF n = 0 THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reversal names an existing entry that is not a reversal, with the opposite amount and the same account, payer, case, fund, charge, invoice, payment and currency';
    END IF;
  END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `billing_payments`
--

DROP TABLE IF EXISTS `billing_payments`;
CREATE TABLE `billing_payments` (
  `payment_id` bigint unsigned NOT NULL,
  `kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'payment' COMMENT 'payment | refund (CHECK). A refund is an attempt of its own, with its own key and status',
  `refunds_payment_id` bigint unsigned DEFAULT NULL COMMENT 'The payment a refund gives back; set exactly when kind is refund (CHECK)',
  `payer_contact_id` int unsigned NOT NULL COMMENT 'contacts.contact_id of who paid (by convention, no FK). Fixed once written (trigger)',
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id it was taken for, when known at the time (by convention, no FK)',
  `fund_id` int unsigned NOT NULL COMMENT 'Where the money lands, or leaves from for a refund. Required: there is no default fund. Fixed once written (trigger)',
  `amount_minor` bigint NOT NULL COMMENT 'The attempt''s amount in minor units, always positive. Fixed once written (trigger): another amount is another attempt',
  `currency` char(3) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Fixed once written (trigger)',
  `state` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'pending | succeeded | failed | refunded | disputed | voided (CHECK). The attempt''s status, which may change; its effect on what is owed is only ever a billing_ledger entry',
  `driver` varchar(30) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The driver that took or recorded it: manual, clio_mirror, test, a processor driver',
  `method_kind` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'card | bank | cash | check | transfer_app | other (app-validated)',
  `method_brand` varchar(30) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Card brand or app name. Never a card number',
  `method_last4` char(4) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Last four digits only, cut by the writer (a longer value would be cut to its FIRST four silently). A full card or account number, a CVV or an expiry is never stored in any column of any billing table',
  `method_holder` varchar(160) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Name on the method; differs from the payer for a third-party payment',
  `received_at` datetime DEFAULT NULL COMMENT 'UTC, when the money was confirmed or recorded',
  `failure_category` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'insufficient_funds | expired | refused | bank_return | other (app-validated), for a failed attempt',
  `idempotency_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'This attempt''s own key, also sent to the processor; unique. utf8mb4_bin: an opaque token',
  `attributes` json DEFAULT NULL,
  `source` varchar(30) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'native' COMMENT 'native, or the driver that imported it (clio_mirror)',
  `external_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'The payment''s id in the system named by source; makes an import repeatable. utf8mb4_bin: an opaque provider id whose case is meaningful, never a join key to core tables',
  `external_rev` smallint unsigned NOT NULL DEFAULT '0' COMMENT 'Which import of that external id this row is. 0 first; a row that replaces a reversed or voided import of the same external id takes the next number',
  `created_by` int DEFAULT NULL COMMENT 'users.user; NULL = automation or import',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `ck_billing_payments_amount` CHECK ((`amount_minor` > 0)),
  CONSTRAINT `ck_billing_payments_case` CHECK (((`case_id` is null) or (`case_id` <> _utf8mb4''))),
  CONSTRAINT `ck_billing_payments_currency` CHECK (regexp_like(`currency`,_utf8mb4'^[A-Z]{3}$',_utf8mb4'c')),
  CONSTRAINT `ck_billing_payments_driver` CHECK ((`driver` <> _utf8mb4'')),
  CONSTRAINT `ck_billing_payments_kind` CHECK ((cast(`kind` as char charset binary) in (_utf8mb4'payment',_utf8mb4'refund'))),
  CONSTRAINT `ck_billing_payments_payer` CHECK ((`payer_contact_id` > 0)),
  CONSTRAINT `ck_billing_payments_received` CHECK (((`received_at` is null) or (`received_at` >= _utf8mb4'2000-01-01'))),
  CONSTRAINT `ck_billing_payments_refund` CHECK (((`kind` = _utf8mb4'refund') = (`refunds_payment_id` is not null))),
  CONSTRAINT `ck_billing_payments_state` CHECK ((cast(`state` as char charset binary) in (_utf8mb4'pending',_utf8mb4'succeeded',_utf8mb4'failed',_utf8mb4'refunded',_utf8mb4'disputed',_utf8mb4'voided')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='One row per attempt to take, record or give back money. Its status changes; the money it moved is in billing_ledger';

--
-- Triggers for table `billing_payments`
--
DELIMITER $$
CREATE TRIGGER `billing_payments_fixed_update` BEFORE UPDATE ON `billing_payments` FOR EACH ROW BEGIN
  IF NOT (NEW.payment_id = OLD.payment_id AND CAST(NEW.kind AS BINARY) = CAST(OLD.kind AS BINARY) AND NEW.refunds_payment_id <=> OLD.refunds_payment_id
      AND NEW.payer_contact_id = OLD.payer_contact_id AND NEW.fund_id = OLD.fund_id
      AND NEW.amount_minor = OLD.amount_minor AND CAST(NEW.currency AS BINARY) = CAST(OLD.currency AS BINARY)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a payment attempt keeps its kind, payer, fund, amount and currency: record another attempt';
  END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `booking_views`
--

DROP TABLE IF EXISTS `booking_views`;
CREATE TABLE `booking_views` (
  `id` int unsigned NOT NULL,
  `slug` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `provider_mode` enum('fixed_one','client_choice','any_auto') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'client_choice',
  `provider_ids` json NOT NULL,
  `appt_type` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `type_key` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `appt_length` smallint NOT NULL,
  `platform` enum('telephone','Zoom','in-person') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'telephone',
  `buffer_min` smallint NOT NULL DEFAULT '0',
  `min_notice_min` smallint NOT NULL DEFAULT '120',
  `horizon_days` smallint NOT NULL DEFAULT '30',
  `granularity_min` smallint NOT NULL DEFAULT '15',
  `slots_per_day` smallint unsigned DEFAULT NULL COMMENT 'How many of the open times of a day the public booking page shows, 1-100; NULL = all. Display only, not a cap on bookings: a booked time is replaced by another open one, and the booking accepts any open time (lib/bookingSlotPick.js). App-validated, not DB-enforced',
  `identity_mode` enum('public','prefill') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public',
  `source_tag` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `collect_note` tinyint(1) NOT NULL DEFAULT '0',
  `confirm_template` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `confirm_sms` tinyint(1) NOT NULL DEFAULT '0',
  `confirm_email` tinyint(1) NOT NULL DEFAULT '0',
  `hook_id` int DEFAULT NULL,
  `title` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `subtitle` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `accent_color` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `logo_url` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `logo_link_url` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `thankyou_html` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `redirect_url` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'https URL the booking widget sends the visitor to after a booking, once the thank-you has shown; in an iframe the host page redirects via the embed snippet. NULL = stay on the thank-you. https-only, app-validated (routes/api.bookingViews.js)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `page_windows` json DEFAULT NULL,
  `footer_html` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this view books for; NULL = the firm. Stamped onto appts.brand_id at booking. No FK: brands are deactivated, never deleted',
  `create_case_type` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Leads L1b: a booking on this view belongs to a case. NULL = no case (the appointment is linked to the contact only). A value = one of the firm''s case types (setting fe-case_types): the booking reuses the contact''s open lead, else creates a case of this type, before the appointment is written (routes/booking.js bookingCase). App-validated, not DB-enforced',
  `share_image_url` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Leads L1b: the picture a link preview of this booking page shows (og:image, lib/shellMeta.js). An https address of a PNG or JPG, never an SVG (lib/shareImageUrl). NULL = the brand''s share_image_url, else the logo when it is not an SVG',
  `questions` json DEFAULT NULL COMMENT 'Leads L2a: the intake questions this view''s public page asks, at most 5: [{id, label, type, required, options?}], type short_text | long_text | yes_no | choice. NULL = none. An id is made once by the editor and never changes: an answer is keyed by it. App-validated (lib/bookingQuestions.js), not DB-enforced; a value that no longer passes is ignored at booking and alerted. The public config sends only the keys forPage names',
  `sms_consent_mode` varchar(12) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Leads L2b: text-message consent on this view''s public page. NULL = off (nothing shown, nothing recorded); notice = sms_consent_text is shown above the Book button, no checkbox; required = a checkbox with the wording that must be ticked, the booking is refused otherwise. App-validated (lib/bookingConsent.js MODES), not DB-enforced; a value that does not pass shows nothing and is alerted. With a mode, every booking stores the wording as shown in appts.appt_intake (consent) and writes one web_form opt-in to comm_consent_events for the contact''s own number, never for a number that is opted out',
  `sms_consent_text` varchar(600) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Leads L2b: the consent wording this view shows, plain TEXT, at most 600 characters; required when sms_consent_mode is set, kept when it is NULL. The firm''s own wording, approved by its attorney: the code supplies none. Shown as text only, never as markup. The public config sends it with the mode and nothing else'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `brands`
--

DROP TABLE IF EXISTS `brands`;
CREATE TABLE `brands` (
  `id` int unsigned NOT NULL,
  `slug` varchar(60) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'short lower-case key, unique; never shown to a client',
  `name` varchar(150) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the brand''s public name; overrides the firm setting firm_name for a branded send',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = retired: kept for the rows that point at it, offered nowhere; brands are deactivated, never deleted',
  `logo_url` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'NULL = inherit the firm setting fe-firm_logo_url',
  `phone` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'digits; the number a client is told to call; NULL = inherit the firm setting fe-firm_phone',
  `site_url` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'NULL = inherit the firm setting fe-firm_site_url',
  `email` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'contact address shown to clients; NULL = inherit the firm setting firm_email',
  `postal_address` json DEFAULT NULL COMMENT 'array of address lines; NULL = inherit the firm setting firm_address',
  `sms_from` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'digits of an active phone_lines number; client texts for a branded record send from it; NULL = inherit the firm setting sms_default_from',
  `email_from` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'an email_credentials address; client email for a branded record sends from it; NULL = inherit the firm setting email_default_from',
  `staff_user` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention): the brand''s default person; NULL = inherit the firm setting firm_default_staff. Read as {{staff.*}} by a branded message whose appointment or case names nobody',
  `manage_cancel_template` text COLLATE utf8mb4_general_ci COMMENT 'SMS after a client cancels on the manage page (resolver text); NULL = inherit the firm setting manage_cancel_template',
  `manage_reschedule_template` text COLLATE utf8mb4_general_ci COMMENT 'SMS after a client reschedules on the manage page (resolver text); NULL = inherit the firm setting manage_reschedule_template',
  `manage_fallback_url` json DEFAULT NULL COMMENT '{url, button_text} offered when the manage page has nothing to manage; NULL = inherit the firm setting manage_fallback_url',
  `public_url` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'https base URL the brand''s client links are minted on, no trailing slash; NULL = the brand''s primary public host (hosts.brand_id) when it has one, else the firm''s public URL',
  `favicon_url` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'NULL = the pages'' built-in favicon',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `created_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  `updated_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  `marketing_footer` json DEFAULT NULL COMMENT 'what a MARKETING email sent as this brand says in its compliance footer: {attorney_name, debt_relief_statement, ad_label}, each {"mode":"none"} (the line is left out) or {"mode":"own","text":"..."}; a key that is absent = the firm''s value. NULL = the firm''s for all three (lib/complianceFooter.js, brandService.marketingFooterValues)',
  `marketing_sender` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the brand''s MARKETING transport: the email of a bulk_ok email_credentials row, claimed by at most one brand (brandService.assertSenders). A marketing campaign, test send or promotional send as this brand goes out from it and from no other; a send as the firm, or as another brand, is refused it (campaignService.assertTransportFor). NULL = none: marketing as this brand is refused — never sent from the firm''s transport',
  `marketing_reply_to` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Reply-To of a marketing email sent as this brand; NULL = the brand''s email, and when that is NULL too no Reply-To (a reply reaches the transport address). Never the firm setting marketing_reply_to (campaignService.marketingReplyTo)',
  `unsub_own_host` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = this brand''s unsubscribe links (/u/<token>) are built on its own address — brands.public_url, else its primary public host (unsubService.baseFor); 0 = on the firm''s. Turning it off also moves the rest of a running campaign to the firm''s host. Turn on only after that host routes /u/* to the app: a brand''s site hosted elsewhere sends only listed paths here (scripts/front-door), and the app cannot see that list',
  `accent_color` varchar(7) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the brand''s accent colour on its public pages - the document-request page''s headings, buttons and progress bars, a booking page whose view sets none, a short link''s dead-link page: #rrggbb, lower case, nothing else (brandService cleanField). NULL = no colour of its own: each page keeps the colour it had (lib/pageBrand.identity)',
  `docs_email` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'where this brand''s clients are told to email documents, in the sending form''s document-request message (lib/docsEmail.js). NULL = the brand''s email; both NULL = the message names no address, only the upload link - never the firm''s',
  `share_image_url` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Leads L1b: the picture a link preview of the brand''s booking pages shows (og:image, lib/shellMeta.js) unless the view has its own. An https address of a PNG or JPG, never an SVG (lib/shareImageUrl). NULL = none: the logo is used when it is not an SVG'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='A separately branded public face of the one firm account (ref/BRANDS_DESIGN.md). An override layer: every nullable column inherits the firm setting it names. Not a tenant: brands share data, staff and calendars.';

-- --------------------------------------------------------

--
-- Table structure for table `calendar_approaching_emitted`
--

DROP TABLE IF EXISTS `calendar_approaching_emitted`;
CREATE TABLE `calendar_approaching_emitted` (
  `source` enum('appt','event') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'which table source_id points at — appts.appt_id | events.event_id',
  `source_id` int NOT NULL,
  `offset_days` smallint NOT NULL COMMENT 'days before item_date; 0 = on the day',
  `item_date` date NOT NULL COMMENT 'the item date this claim was made against. IN THE KEY on purpose: an in-place date move invalidates the old claim and re-arms every rung for the new date.',
  `emitted_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='U8/A6: calendar.approaching claim ledger. INSERT IGNORE; affectedRows=1 = claimed.';

-- --------------------------------------------------------

--
-- Table structure for table `calendar_item_types`
--

DROP TABLE IF EXISTS `calendar_item_types`;
CREATE TABLE `calendar_item_types` (
  `type_key` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `kind` enum('hearing','meeting','deadline','conference','other') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'byte-identical to events.kind (E0a). meeting → appts, else → events (v0.5 §3.3.2).',
  `singleton` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'U2: data only. Enforced by the U6 write API behind unified_singleton_enabled.',
  `blocks_default` enum('attendee','firm','none') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'attendee' COMMENT 'U2: data only (was court_item_policy.blocks). Read at U6/U7.',
  `client_attends` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'U2: data only (was court_item_policy.attendance). Read at U6/U7.',
  `default_length` smallint DEFAULT NULL COMMENT 'minutes; court_v2 schema_gaps duration lands here (U7)',
  `approaching_offsets` json DEFAULT NULL COMMENT 'U8/A6: days-before offsets that emit calendar.approaching, e.g. [7,1]. NULL/[] = none. Distinct ints 0..365.',
  `ingest_aliases` json DEFAULT NULL COMMENT 'inbound free text → this key, WRITE TIME ONLY; never the row''s own label (ci)',
  `case_types` json DEFAULT NULL COMMENT 'picker scoping; NULL = all case types',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT 'gates pickers only; inactive types still resolve',
  `sort_order` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `calendar_type_options`
--

DROP TABLE IF EXISTS `calendar_type_options`;
CREATE TABLE `calendar_type_options` (
  `id` int unsigned NOT NULL,
  `type_key` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'FK-by-convention → calendar_item_types.type_key (no FK constraints, repo convention). Meeting types only.',
  `label` varchar(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'picker text override; NULL = the type''s label. Display only — appt_type is always the TYPE label.',
  `length` smallint unsigned NOT NULL COMMENT 'minutes offered by this option (1..1440)',
  `surfaces` json NOT NULL COMMENT 'non-empty subset of the closed surface vocabulary',
  `sort_order` int NOT NULL DEFAULT '0' COMMENT 'within the type; types order by calendar_item_types.sort_order first',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT 'inactive options are not offered; the type''s own active flag also gates',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='U2b: staff-picker options per calendar item type (length × surfaces). Presentation, not identity.';

-- --------------------------------------------------------

--
-- Table structure for table `campaign_clicks`
--

DROP TABLE IF EXISTS `campaign_clicks`;
CREATE TABLE `campaign_clicks` (
  `click_id` int unsigned NOT NULL,
  `campaign_id` int NOT NULL COMMENT 'the campaign the clicked send belongs to (correlated like every SES event: result_id+campaign_id tags, provider_message_id second)',
  `result_id` int NOT NULL COMMENT 'the campaign_results row of the recipient who clicked. Uncorrelated clicks (no row — e.g. a C7 triggered send) are not stored',
  `link` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the clicked URL as SES reports it (detail.click.link), truncated to 512 — grouping and display only. utf8mb4_bin: URL paths/queries are case-sensitive, GROUP BY must not merge case variants',
  `clicked_at` datetime(3) NOT NULL COMMENT 'UTC event time (detail.click.timestamp)',
  `provider_event_id` varchar(128) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'EventBridge event id + recipient (ses.js eventIdFor) — the idempotency key: a replayed or hook-retried event inserts nothing (uk_provider_event). The INSERT is INSERT IGNORE inside the event transaction'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='one row per SES Click event on a correlated marketing send (C6). getCampaign aggregates per link. Low volume: every click a recipient makes, firm-sized lists';

-- --------------------------------------------------------

--
-- Table structure for table `campaign_contacts`
--

DROP TABLE IF EXISTS `campaign_contacts`;
CREATE TABLE `campaign_contacts` (
  `id` int unsigned NOT NULL,
  `campaign_id` int NOT NULL,
  `contact_id` int unsigned NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `campaign_results`
--

DROP TABLE IF EXISTS `campaign_results`;
CREATE TABLE `campaign_results` (
  `result_id` int NOT NULL,
  `campaign_id` int NOT NULL,
  `contact_id` int NOT NULL,
  `status` enum('sent','failed','skipped','sending','unknown') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'one row per recipient (uq_campaign_contact). The send reservation (C1, at most once): campaignService.executeSend INSERTs the row as sending (result_meta.attempt_id) BEFORE the provider call, then UPDATEs that attempt''s row to sent; a definite provider refusal deletes the reservation before retry / failed. A later attempt finding a sending row never resends: the row becomes unknown (the provider may have accepted it). sending is NOT done for checkCompletion; unknown is (and counts like failed for the final status). skipped / failed with no provider call are recorded first-wins (never overwrite an existing row)',
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `sent_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `result_meta` json DEFAULT NULL,
  `provider_message_id` varchar(128) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the provider message id of the send (SES: the id in the 250 reply, emailService info.providerMessageId; SES events carry it as detail.mail.messageId). Written by campaignService.executeSend''s sent update when the transport returned one (C1; never overwrites a value already stored), and by mail_event_ingest when it correlated by the result_id tag first. Second correlation key after the result_id message tag. ref/YISRAMAIL_DESIGN.md §5.2',
  `delivery_status` enum('unknown','delivered','bounced_hard','bounced_soft','complained','rejected') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'unknown' COMMENT 'the strongest provider outcome seen (mail_event_ingest, from SES events): complained > bounced_hard > rejected > delivered > bounced_soft > unknown — a weaker later event never downgrades it. bounced_soft = SES Bounce Transient/Undetermined or DeliveryDelay; rejected = Reject or Rendering Failure. unknown = no event yet (and every send before T2)',
  `delivered_at` datetime(3) DEFAULT NULL COMMENT 'UTC time of the first SES Delivery event for this send (mail_event_ingest)',
  `bounced_at` datetime(3) DEFAULT NULL COMMENT 'UTC time of the first SES Bounce / DeliveryDelay event for this send, hard or soft (mail_event_ingest)',
  `complained_at` datetime(3) DEFAULT NULL COMMENT 'UTC time of the first SES Complaint event for this send (mail_event_ingest)',
  `delivery_diag` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the provider diagnostic behind delivery_status (bounce diagnosticCode, complaint feedback type, reject reason, delay status), at most 255 characters; overwritten only when delivery_status changes',
  `bounce_subtype` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the SES bounceSubType of the bounce behind delivery_status (mail_event_ingest; set when a bounce raises the status). OnAccountSuppressionList / EmailValidationSuppressed / OnTenantSuppressionList are SES refusing a known-bad address: still bounced_hard and an opt-out, but NOT counted in mailEventService.transportHealth bounce rate (AWS: they do not count toward the bounce rate)',
  `opened_at` datetime(3) DEFAULT NULL COMMENT 'UTC time of the first SES Open OR Click event for this send (mail_event_ingest — a click proves an open). Set once, engagement axis: never touches delivery_status. Apple MPP prefetch inflates opens; clicks are the honest signal (C6). NULL = no event (every send before C6, and every send while the config set did not publish Open/Click)',
  `clicked_at` datetime(3) DEFAULT NULL COMMENT 'UTC time of the first SES Click event for this send (mail_event_ingest). Set once. Per-link detail in campaign_clicks. Footer unsubscribe/preference links carry ses:no-track, so an unsubscribe never counts as engagement (C6)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `campaign_segments`
--

DROP TABLE IF EXISTS `campaign_segments`;
CREATE TABLE `campaign_segments` (
  `id` int unsigned NOT NULL,
  `name` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Display name ("Newsletter — everyone"). Not unique: archive keeps the old row, a re-save may reuse the name.',
  `filter_json` json NOT NULL COMMENT 'The saved contact filter: exactly the GET /api/campaigns/contacts keys (tags[], case_type, case_subtype, case_stage[], case_open_after, case_open_before, channel). {} = everyone. Validated on every save by campaignSegmentService (unknown key refused); RE-RUN when picked in compose — never a frozen contact list, and never class/topic (those belong to the campaign being composed).',
  `created_by` tinyint unsigned DEFAULT NULL COMMENT 'users.user of the author; NULL when the user is gone.',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `archived` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = hidden from the compose picker; rows are archived, never deleted (a campaign may have been built from one).'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='YisraMail C4 (§6.2): saved audience filters for campaign compose. The filter is re-evaluated at pick time; campaign recipients still freeze at create and consent is re-checked per recipient at send.';

-- --------------------------------------------------------

--
-- Table structure for table `campaigns`
--

DROP TABLE IF EXISTS `campaigns`;
CREATE TABLE `campaigns` (
  `campaign_id` int NOT NULL,
  `type` enum('sms','email') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `sender` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `subject` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `body` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `attachment_url` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `include_signature` tinyint(1) NOT NULL DEFAULT '0',
  `created` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `status` enum('draft','scheduled','sending','sent','failed','partial_fail','canceled','paused') COLLATE utf8mb4_general_ci DEFAULT 'draft' COMMENT 'scheduled (future send) -> sending (the first send flips it) -> sent / failed / partial_fail (campaignService.checkCompletion when every recipient has a terminal result: unknown counts like failed); canceled (cancelCampaign, from draft / scheduled / sending / paused — pending jobs deleted); paused (C1: PATCH from scheduled / sending — pending send jobs stay pending but PARKED (scheduled_time + 1000 years, never due), the pump stops; resume = sending again, the parked jobs re-staggered from now). draft is never written. ref/YISRAMAIL_DESIGN.md §6.4',
  `scheduled_time` datetime DEFAULT NULL,
  `created_by` tinyint unsigned DEFAULT NULL,
  `result_summary` json DEFAULT NULL,
  `contact_count` int unsigned NOT NULL DEFAULT '0',
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `class` enum('operational','marketing') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'operational' COMMENT 'the send class chosen at compose (C1, ref/YISRAMAIL_DESIGN.md §6.1), enforced by campaignService.createCampaign (every caller, API keys included): operational = about the recipient''s case, appointment or account; email asks NO consent (D18), SMS asks scope all (D19); capped at campaign_operational_cap unless confirmed over the cap (bulk_confirmed_count). marketing = email only (D1), topic required, a bulk_ok sender, the campaigns.bulk capability, and refused while app_settings marketing_send_enabled is not exactly 1 (create 422; executeSend records skipped marketing_disabled — and marketing_path_unbuilt until C2 builds the marketing send path)',
  `topic_key` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'marketing campaigns only (NULL for operational): the comm_topics.topic_key recipients are sent under and can unsubscribe from — shape [a-z0-9_]{1,40} (interpolated into SQL by optoutService), validated at create as an existing, active email topic; executeSend asks consent for scope marketing + this topic',
  `bulk_confirmed_count` int unsigned DEFAULT NULL COMMENT 'operational campaigns over the cap only (D16): the recipient count a campaigns.bulk holder typed to confirm the send (equals contact_count; audited as admin_audit_log tool campaign_over_cap). NOT NULL marks the campaign over-cap: paced (staggered jobs + a campaign_pump job) and allowed to send through a bulk_ok email row (bulk:true, no footer, no headers). NULL = within the cap, or marketing',
  `send_snapshot` json DEFAULT NULL COMMENT 'marketing campaigns only (C2, MRPC 7.2(b) — keep >= 2 years): written ONCE by the first marketing send (conditional UPDATE ... WHERE send_snapshot IS NULL; a concurrent first send reads the winner back) — {v, taken_at, firm (complianceFooter.firmValues at send start), topic {topic_key,label,consent_model}, reply_to, list_id, sender, subject, html, text (the template copy with the footer injected; token_placeholder names the per-recipient token)}. Every recipient renders its footer and refs.firm FROM it, so a settings edit mid-send cannot split the campaign. NULL = no marketing send has started (and every operational campaign)',
  `design_id` int unsigned DEFAULT NULL COMMENT 'email_designs.id the body was composed from (C3, FK by convention, no constraint): provenance for "duplicate last month''s" — never re-read at send. createCampaign accepts it only for an EMAIL campaign naming an existing, non-archived design (400 unknown_design / design_archived / design_not_email); the body stays exactly what the caller sent (the send renders campaigns.body, not the design). NULL = composed without the Designer',
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this campaign speaks for; NULL = the firm. Chosen at compose, on either class. Operational: read at send as the brand behind {{firm.*}}, {{brand.*}} and {{staff.*}}. Marketing: the brand''s name, phone, postal address and footer lines (brands.marketing_footer) are frozen into send_snapshot when the send starts. No FK: brands are deactivated, never deleted'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `case_relate`
--

DROP TABLE IF EXISTS `case_relate`;
CREATE TABLE `case_relate` (
  `case_relate_id` int unsigned NOT NULL,
  `case_relate_case_id` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_relate_client_id` int unsigned NOT NULL,
  `case_relate_type` enum('Primary','Secondary','Other','Bystander') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `case_relate`
--
DELIMITER $$
CREATE TRIGGER `trg_prevent_duplicate_insert` BEFORE INSERT ON `case_relate` FOR EACH ROW BEGIN
    IF EXISTS (
        SELECT 1
        FROM case_relate
        WHERE case_relate_case_id = NEW.case_relate_case_id
        AND case_relate_client_id = NEW.case_relate_client_id
        AND case_relate_type = NEW.case_relate_type
    ) THEN
        SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Duplicate entry based on case_id, client_id, and case_relate_type is not allowed';
    END IF;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `trg_prevent_duplicate_update` BEFORE UPDATE ON `case_relate` FOR EACH ROW BEGIN
    IF EXISTS (
        SELECT 1
        FROM case_relate
        WHERE case_relate_case_id = NEW.case_relate_case_id
        AND case_relate_client_id = NEW.case_relate_client_id
        AND case_relate_type = NEW.case_relate_type
    ) THEN
        SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Duplicate entry based on case_id, client_id, and case_relate_type is not allowed';
    END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `case_requirement_overrides`
--

DROP TABLE IF EXISTS `case_requirement_overrides`;
CREATE TABLE `case_requirement_overrides` (
  `id` int unsigned NOT NULL,
  `case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `requirement_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('na','done') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `note` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `set_by` int NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `case_stage_aged_emitted`
--

DROP TABLE IF EXISTS `case_stage_aged_emitted`;
CREATE TABLE `case_stage_aged_emitted` (
  `id` bigint unsigned NOT NULL,
  `stage_log_id` bigint unsigned NOT NULL,
  `threshold_days` int NOT NULL,
  `case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `emitted_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `case_stage_log`
--

DROP TABLE IF EXISTS `case_stage_log`;
CREATE TABLE `case_stage_log` (
  `id` bigint unsigned NOT NULL,
  `case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `template_id` int unsigned DEFAULT NULL,
  `stage_id` int unsigned DEFAULT NULL,
  `stage_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_stage` enum('Open','Pending','Filed','Concluded','Closed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status_label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `entered_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `entered_by` tinyint DEFAULT NULL,
  `source` enum('manual','system','import') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'manual',
  `note` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `cases`
--

DROP TABLE IF EXISTS `cases`;
CREATE TABLE `cases` (
  `case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_number` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'OPAQUE free text server-side; docket-shape parsing is client-only (BK-specific). Collision check = equality',
  `case_number_full` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_caption` varchar(150) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_our_role` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_type` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_subtype` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `pipeline_phase` enum('intake','case') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'intake' COMMENT 'T8 lifecycle axis: intake funnel vs post-retainer case. Written by pipelineService.advanceStage from the entered stage template role.',
  `case_stage` enum('Open','Pending','Filed','Concluded','Closed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Open',
  `case_status` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_rec` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_open_date` date DEFAULT NULL,
  `case_file_date` date DEFAULT NULL,
  `case_close_date` date DEFAULT NULL,
  `case_discharge_date` date DEFAULT NULL,
  `case_garnish` set('Pre-Petition','Post-Petition') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'BK',
  `case_issues_bk_vehicle` set('Reaffirmation','Redemption','Replacement') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_issues_bk_other` set('Automatic Stay Violation','Student Loans','Confirmation Objections','Other') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_pre_petition` set('Sent','Signed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_post_petition` set('Sent','Signed','N/A') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_1st_course` set('Sent Info','Received','Filed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_2nd_course` set('Sent Info','Received','Filed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `matrix` set('Extension Motion','Uploaded') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `matrix_date_original` date DEFAULT NULL,
  `matrix_date_proposed` date DEFAULT NULL,
  `schedules` set('Extension Motion','Filed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `schedules_due_original` date DEFAULT NULL,
  `schedules_due_proposed` date DEFAULT NULL,
  `filing_fee` set('Order Uploaded','Order Issued','Show Cause','Deadline Extended','Fee Paid','Fee Waived') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `final_installment` date DEFAULT NULL,
  `show_cause` datetime DEFAULT NULL,
  `filing_fee_extended_deadline` date DEFAULT NULL,
  `docs` set('Uploaded','Missing') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `docs_due` date DEFAULT NULL,
  `docs_missing` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_intake_form` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_detailed_form` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_detailed_link` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_ISSN_form` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_form` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_341_form` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_source` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_source_ref` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_primary_reason` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_judge` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Free text, AUTHORITATIVE. case_judge_contact_id fills on match / NULLs on miss; resolution never blocks a write',
  `case_judge_contact_id` int unsigned DEFAULT NULL,
  `case_trustee` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Free text, AUTHORITATIVE. Twin: case_trustee_contact_id. Canonical vocab = trustee roster (contacts with Trustee role; lib/trusteeRoster)',
  `case_trustee_contact_id` int unsigned DEFAULT NULL,
  `case_341_link` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `case_chapter` char(2) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_341_current` datetime DEFAULT NULL,
  `case_341_initial` date DEFAULT NULL,
  `case_objection` date DEFAULT NULL,
  `case_180` date DEFAULT NULL,
  `case_preference` date DEFAULT NULL,
  `341_appt_id` int NOT NULL,
  `341_status` enum('Continued','Completed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `341_docs` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `341_amend` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `341_notes` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_notes` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_alerts` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `bk_fee_application` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_fee_order_proposed` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_fee_order_issued` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_fee_amounts` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `bk_fee_dates_due` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `bk_fee_due` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_funding_app` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_clio_pay_schedule` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_reaffirmation` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_ch13_plan_filed` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_ch13_plan_cos` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_dismissal_notice` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_confirmation_hearing` date DEFAULT NULL,
  `bk_confirmation_exp_discharge` date DEFAULT NULL,
  `bk_confirmation_cert` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_2nd_course_due` date DEFAULT NULL,
  `bk_outcome` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_followup_email` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `bk_7steps_course` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this case belongs to; NULL = the firm. Set by staff on the case, or STAMPED at creation from the booking view whose booking created the case (booking_views.brand_id, leads L1c); never derived at read time, and a lead a booking joins keeps its own. Read by sends about the case that have no appointment of their own, and offered as the brand of an appointment made on the case. No FK: brands are deactivated, never deleted',
  `staff_user` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention): the staff member who carries this case; NULL = nobody set. Set by staff on the case, never derived. Read as {{staff.*}} by a message about the case that has no appointment of its own (an appointment''s person is appts.appt_with)',
  `custom` json NOT NULL DEFAULT (json_object()) COMMENT 'Custom-field values (ref/CUSTOM_FIELDS_DESIGN.md). Keys are field_defs.field_key (cf_*, entity=case). Written ONLY by caseService.updateCase: per-key JSON_SET/JSON_REMOVE in the same UPDATE as core columns, never read-modify-write. NEVER read or compare custom->>''$.k'' in SQL (the S3 virtual column is the only comparison surface). Never store JSON null (clear = JSON_REMOVE). Excluded by name from event envelopes, resolver and reports.',
  `cf_clio_matter` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (json_value(`custom`, _utf8mb4'$.cf_clio_matter' returning char(255) character set utf8mb4)) VIRTUAL,
  `cf_court` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (json_value(`custom`, _utf8mb4'$.cf_court' returning char(255) character set utf8mb4)) VIRTUAL,
  `cf_intake_channel` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (json_value(`custom`, _utf8mb4'$.cf_intake_channel' returning char(255) character set utf8mb4)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `cases`
--
DELIMITER $$
CREATE TRIGGER `trg_cases_ct_compat_ins` BEFORE INSERT ON `cases` FOR EACH ROW BEGIN
  -- Block A: legacy normalize
  IF NEW.case_type LIKE 'Bankruptcy - Ch%' THEN
    SET NEW.case_subtype = CONCAT('Chapter ', TRIM(SUBSTRING_INDEX(NEW.case_type, '.', -1)));
    SET NEW.case_type = 'Bankruptcy';
  END IF;
  -- Block B: fill whichever side is missing
  IF NEW.case_type = 'Bankruptcy' THEN
    IF NEW.case_chapter <> '' AND NEW.case_subtype = '' THEN
      SET NEW.case_subtype = CONCAT('Chapter ', NEW.case_chapter);
    ELSEIF NEW.case_subtype LIKE 'Chapter %' AND NEW.case_chapter = '' THEN
      SET NEW.case_chapter = SUBSTRING(NEW.case_subtype, 9);
    END IF;
  END IF;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `trg_cases_ct_compat_upd` BEFORE UPDATE ON `cases` FOR EACH ROW BEGIN
  -- Block A: legacy normalize
  IF NEW.case_type LIKE 'Bankruptcy - Ch%' THEN
    SET NEW.case_subtype = CONCAT('Chapter ', TRIM(SUBSTRING_INDEX(NEW.case_type, '.', -1)));
    SET NEW.case_type = 'Bankruptcy';
  END IF;
  -- Block B: changed field wins
  IF NEW.case_type = 'Bankruptcy' THEN
    IF NEW.case_chapter <> OLD.case_chapter AND NEW.case_chapter <> '' THEN
      SET NEW.case_subtype = CONCAT('Chapter ', NEW.case_chapter);
    ELSEIF NEW.case_subtype <> OLD.case_subtype THEN
      IF NEW.case_subtype LIKE 'Chapter %' THEN
        SET NEW.case_chapter = SUBSTRING(NEW.case_subtype, 9);
      ELSEIF NEW.case_subtype = '' THEN
        SET NEW.case_chapter = '';
      END IF;
    END IF;
  END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `casey_card_steps`
--

DROP TABLE IF EXISTS `casey_card_steps`;
CREATE TABLE `casey_card_steps` (
  `id` bigint unsigned NOT NULL,
  `card_id` bigint unsigned NOT NULL,
  `step_no` tinyint NOT NULL COMMENT 'Position on the card, from 1. Steps are claimed in order: step N is claimable only when every earlier step is applied.',
  `method` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'POST, PUT, PATCH or DELETE (a card never carries a GET).',
  `path` varchar(2000) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The path as proposed, query string included: concrete, or a template with $N.field reference segments standing for route parameters (S3c). At proposal the route it reaches — by dispatch, or by structure for a template — was proposable (lib/caseySensitivity) and allowed for this user; a template''s resolved path must dispatch to that same route at claim (path_sent).',
  `body` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT 'The request body as JSON TEXT as proposed — the EXACT bytes the browser sends (apiSend takes a string body as is) unless it carries $N.field references, which the claim resolves into body_sent (then THAT is what is sent). What the card shows is byte-for-byte what the route receives. NULL for a step without a body.',
  `path_sent` varchar(2000) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'The concrete path the browser was handed at claim, after every $N.field reference in `path` was replaced from an earlier step''s stored (redacted) result. NULL when the path carried no reference — then `path` is what was sent.',
  `body_sent` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT 'The request body as JSON TEXT the browser was handed at claim, after every $N.field reference in `body` was replaced — the exact bytes sent. NULL when the body carried no reference — then `body` is what was sent. A reference that cannot be resolved (the earlier step not applied, the field missing, or its value [redacted]) fails the step before anything is sent (status failed, result {error:UNRESOLVED}).',
  `tier` tinyint NOT NULL COMMENT 'This step''s own lib/caseySensitivity tier (the card''s tier is the max).',
  `purpose` varchar(300) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The model''s one line on why this step (shown on the card).',
  `status` enum('pending','claimed','applied','failed','declined','skipped') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending' COMMENT 'pending: not yet run. claimed: the browser took the claim and is about to send (POST /api/casey/cards/:id/claim) — a step still claimed when the card is resumed is reported to the model as UNKNOWN (the request may have landed; it is never re-sent automatically). applied: the route answered 2xx. failed: the route answered an error (http_status). declined: the card was declined while this step was pending. skipped: the card was resumed while this step was still pending (an earlier step failed, or the user stopped).',
  `claim_token` char(36) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'A random receipt handed to the claimer; the settle must carry it, so a stale tab that merely reads the card cannot settle a step it did not run. Never stored in the chat.',
  `http_status` smallint DEFAULT NULL COMMENT 'The route''s HTTP status, from the settle.',
  `result` longtext COLLATE utf8mb4_general_ci COMMENT 'The route''s JSON answer (or error body) as reported by the browser at settle, cut to 16 KB with a marker. Fed to the model in the outcome message as the step''s result.',
  `idempotency_key` varchar(100) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'casey:<card_id>:<step_no> — sent as the Idempotency-Key header on the step''s request; wired routes (lib/requestIdempotency WIRED_ROUTES) replay the first result, others ignore it. The ledger claim is the double-submit guard either way (§8.6).',
  `claimed_at` datetime DEFAULT NULL COMMENT 'UTC.',
  `settled_at` datetime DEFAULT NULL COMMENT 'UTC.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Casey v2 card steps (ref/CASEY_V2_DESIGN.md §4.5, §8.6): the generalised action ledger — one row per step of a card, claimed by the browser before the request and settled after it. A claimed step without a settle is unknown and is never re-sent. Deleting the card deletes them.';

-- --------------------------------------------------------

--
-- Table structure for table `casey_cards`
--

DROP TABLE IF EXISTS `casey_cards`;
CREATE TABLE `casey_cards` (
  `id` bigint unsigned NOT NULL,
  `chat_id` bigint unsigned NOT NULL COMMENT 'The chat whose turn proposed the card (casey_chats.id; cascade).',
  `user_id` int NOT NULL COMMENT 'users.user who owns the chat — the only identity that may read, approve, decline or resume the card. The steps run AS this user through the shell''s apiSend.',
  `tool_use_id` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The api_write tool_use block id (casey_messages content) this card answers; the tool''s own result in that turn is only "card proposed". The outcome reaches the model as the FIRST text block of the next user message, built from casey_card_steps, never from the browser''s words.',
  `tier` tinyint NOT NULL COMMENT 'The highest lib/caseySensitivity tier among the steps: 1 ordinary write (collapsed details), 2 sensitive (the exact content shown open), 3 superuser (labelled; the elevation prompt comes from apiSend). A T3 card is only ever created for a superuser.',
  `summary` varchar(300) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The model''s one-line summary of the card — may be wrong; the step rows are the truth.',
  `status` enum('proposed','approved','declined','resumed') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'proposed' COMMENT 'proposed: waiting for the user. approved: the user clicked Approve (set by the first step claim). declined: the user declined (note in decline_note), or sent another message instead (implicit). resumed: the outcome was fed to the model (terminal; set by POST /api/casey/turn/resume or by the plain turn that resolved it).',
  `decline_note` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'The user''s optional reason on Decline; the fixed implicit text when they continued without acting.',
  `resumed_at` datetime DEFAULT NULL COMMENT 'UTC. When the outcome went to the model.',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC (the pool runs UTC).'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Casey v2 cards (ref/CASEY_V2_DESIGN.md §4.4): one row per api_write proposal — a write (or an ordered list of writes) the model wants the user to approve. The steps are casey_card_steps rows. Deleting the chat deletes them.';

-- --------------------------------------------------------

--
-- Table structure for table `casey_chats`
--

DROP TABLE IF EXISTS `casey_chats`;
CREATE TABLE `casey_chats` (
  `id` bigint unsigned NOT NULL,
  `user_id` int NOT NULL COMMENT 'users.user; the ownership boundary for every read and write. A transcript is private to the person who had it, superusers included, until the S4 review view reads with its own gate.',
  `title` varchar(120) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The first message, whitespace-normalised and cut.',
  `model` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The Claude model id FROZEN at creation (casey_v2_model then). The model''s thinking blocks are bound to it, so a chat never changes model; a settings change applies to new chats.',
  `effort` varchar(16) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'output_config.effort frozen at creation (casey_v2_effort then).',
  `prompt_version` varchar(32) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'lib/caseyPrompt.signature(tools) the chat was last continued under. When the current signature differs, the loop drops the stored thinking blocks before continuing (they cannot be replayed against a changed prefix), raises thinking_floor_seq past them and re-stamps this.',
  `thinking_floor_seq` int NOT NULL DEFAULT '0' COMMENT 'Rows with seq below this have their thinking / redacted_thinking blocks DROPPED on every load: they were produced under another prefix (a prompt or tool change, or a binding 400) and can never be replayed. Only ever raised. The rows themselves are never edited.',
  `running_since` datetime DEFAULT NULL COMMENT 'UTC. Set by the ONE conditional UPDATE that claims the chat for a turn (one turn in flight per chat; a second POST /api/casey/turn is 409), cleared when the turn ends. A claim older than 15 minutes is treated as free (a turn that died with its instance; the longest turn — the 5-minute tool budget plus the closing call and the one 64k retry at 120 s each — ends well inside it).',
  `stop_requested_at` datetime DEFAULT NULL COMMENT 'UTC. Set by POST /api/casey/turn/stop while a turn is running (running_since not NULL); the loop checks it before every model call and ends the turn with a text-only [Stopped by the user.] row. Cleared by the next claim.',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC (the pool runs UTC).',
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC; the chat list orders by it.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Casey v2 chats (ref/CASEY_V2_DESIGN.md §4.6): one row per conversation of the tool-use loop, private to its user; the messages are casey_messages rows.';

-- --------------------------------------------------------

--
-- Table structure for table `casey_messages`
--

DROP TABLE IF EXISTS `casey_messages`;
CREATE TABLE `casey_messages` (
  `id` bigint unsigned NOT NULL,
  `chat_id` bigint unsigned NOT NULL,
  `seq` int NOT NULL COMMENT 'Position in the chat, from 1; the Messages API array is the rows in seq order.',
  `role` enum('user','assistant') COLLATE utf8mb4_general_ci NOT NULL,
  `content` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'The message''s content BLOCK ARRAY as JSON TEXT, the exact bytes sent to or received from the Messages API (text, tool_use, tool_result, thinking with its signature, redacted_thinking), so a later turn replays it byte-for-byte. Deliberately NOT a json column: MySQL re-orders object keys and normalises numbers in a JSON column, which breaks the prompt-cache prefix at the first tool_use input (S2 review). Never edited in place: where the loop had to alter an assistant turn (cut by max_tokens, a refusal, an ignored budget note) it stores a text-only assistant message instead.',
  `meta` json DEFAULT NULL COMMENT 'Assistant rows: {ai_call_id, stop_reason, usage, cost_cents, ms, altered?}. User rows carrying tool results: {tool_calls:[{id, name, ok, code, bytes, ms, truncated}], budget_note?}. The user row that opens a turn: {context:{...}} the context block was built from.',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Casey v2 messages (ref/CASEY_V2_DESIGN.md §4.6): the raw Messages API array of one chat, one row per message. Deleting the chat deletes them.';

-- --------------------------------------------------------

--
-- Table structure for table `casey_notes`
--

DROP TABLE IF EXISTS `casey_notes`;
CREATE TABLE `casey_notes` (
  `id` bigint unsigned NOT NULL,
  `scope` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'What the note steers: ''global'' (appended to Casey v2''s system prompt on every turn, services/casey/notes.js → lib/caseyPrompt.systemText) or a route family as lib/routeFamilies.familyOf names it (''/api/contacts''), returned with every lookup_routes hit in that family. App-validated.',
  `version` int unsigned NOT NULL COMMENT '1..n per scope, in save order; the CURRENT note of a scope is its highest version. Rows are never updated or deleted: a restore writes a new version carrying an older body, so every edit — and who made it — stays readable.',
  `body` mediumtext COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The note''s text as saved (LF line ends, trailing whitespace stripped). Blank = the scope has no note in force. Caps (app-enforced, services/casey/notes.js): 20,000 characters for global, 2,000 for a family — the global body rides in the cached prompt prefix of EVERY turn.',
  `edit_note` varchar(300) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Why this version was saved, in the editor''s words (required); a restore carries "Restored version N: …".',
  `author_id` int DEFAULT NULL COMMENT 'users.user who saved it; NULL for the migration''s seed.',
  `author_name` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The author''s username at save time, denormalised so the history reads without a join (''seed'' for the migration''s own version 1).',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC (the pool runs UTC).'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Casey v2 pitfalls document (ref/CASEY_V2_DESIGN.md §4.7): versioned notes the firm edits in Admin → Casey Notes. The global scope is appended to the system prompt (an edit changes prompt_version, so open chats drop their stored thinking once); a family scope rides with lookup_routes hits. Casey itself can never write here (every /api/casey route is never proposable).';

-- --------------------------------------------------------

--
-- Table structure for table `channel_grants`
--

DROP TABLE IF EXISTS `channel_grants`;
CREATE TABLE `channel_grants` (
  `id` int unsigned NOT NULL,
  `user` tinyint NOT NULL COMMENT 'users.user (FK by convention), or -1 = the grantee Everyone (all staff): at most one such row per channel, can_read / can_send only, never can_manage (app-validated; services/mailboxService.js EVERYONE). Never 0 - automation bypasses grants (D6)',
  `channel_type` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'mailbox | phone_line - app-validated vocabulary, VARCHAR not ENUM so a new channel needs no ALTER',
  `channel_id` int unsigned NOT NULL COMMENT 'mailboxes.id when mailbox; phone_lines.id when phone_line (FK by convention)',
  `can_read` tinyint(1) NOT NULL DEFAULT '0',
  `can_send` tinyint(1) NOT NULL DEFAULT '0',
  `can_manage` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'grant others on this channel + edit its non-connection settings; never implies read/send',
  `granted_by` tinyint NOT NULL COMMENT 'users.user who created the row; history of later flag edits lives in admin_audit_log (tool=mailboxes for mailbox rows, tool=phone_lines for phone_line rows)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Channel access grants (D6). Enforced on INTERACTIVE routes only - never inside emailService/phoneService, so automation sends bypass. SU short-circuits in mailboxService; users.roles attorney READS every mailbox and every phone line without a row (send/manage still need one). phone_line rows since S-PH (2026-10-12): the Comms phone tab, the phone-line send route, and staff-JWT /internal/sms|mms/send';

-- --------------------------------------------------------

--
-- Table structure for table `checkitems`
--

DROP TABLE IF EXISTS `checkitems`;
CREATE TABLE `checkitems` (
  `id` int NOT NULL,
  `checklist_id` int NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('incomplete','complete') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'incomplete',
  `position` int DEFAULT NULL,
  `tag` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_date` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_date` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `checkitems1`
--

DROP TABLE IF EXISTS `checkitems1`;
CREATE TABLE `checkitems1` (
  `checkitem_id` int unsigned NOT NULL,
  `checkitem_name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `checkitem_list_id` int unsigned NOT NULL,
  `checkitem_status` enum('complete','incomplete') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'incomplete'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `checkitems1`
--
DELIMITER $$
CREATE TRIGGER `insert_checklist_status` AFTER INSERT ON `checkitems1` FOR EACH ROW BEGIN
    DECLARE total_checkitems INT;
    DECLARE completed_checkitems INT;

    SELECT COUNT(*) INTO total_checkitems FROM checkitems1 WHERE checkitem_list_id = NEW.checkitem_list_id;
    SELECT COUNT(*) INTO completed_checkitems FROM checkitems1 WHERE checkitem_list_id = NEW.checkitem_list_id AND checkitem_status = 'complete';

    IF total_checkitems = completed_checkitems THEN
        UPDATE checklists SET checklist_status = 'complete' WHERE checklist_id = NEW.checkitem_list_id;
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Checklist is complete';
    ELSE
        UPDATE checklists SET checklist_status = 'incomplete' WHERE checklist_id = NEW.checkitem_list_id;
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Checklist is incomplete';
    END IF;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `update_checklist_status` AFTER UPDATE ON `checkitems1` FOR EACH ROW BEGIN
    DECLARE total_checkitems INT;
    DECLARE completed_checkitems INT;

    SELECT COUNT(*) INTO total_checkitems FROM checkitems1 WHERE checkitem_list_id = NEW.checkitem_list_id;
    SELECT COUNT(*) INTO completed_checkitems FROM checkitems1 WHERE checkitem_list_id = NEW.checkitem_list_id AND checkitem_status = 'complete';

    IF total_checkitems = completed_checkitems THEN
        UPDATE checklists SET checklist_status = 'complete' WHERE checklist_id = NEW.checkitem_list_id;
        SIGNAL SQLSTATE '02999' SET MESSAGE_TEXT = 'Checklist is complete';
    ELSE
        UPDATE checklists SET checklist_status = 'incomplete' WHERE checklist_id = NEW.checkitem_list_id;
        SIGNAL SQLSTATE '02999' SET MESSAGE_TEXT = 'Checklist is incomplete';
    END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `checklists`
--

DROP TABLE IF EXISTS `checklists`;
CREATE TABLE `checklists` (
  `id` int NOT NULL,
  `title` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `kind` enum('checklist','note') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'checklist',
  `body` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `status` enum('incomplete','complete') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'incomplete',
  `created_date` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_date` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `created_by` tinyint NOT NULL,
  `link` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `link_type` enum('contact','case','bill','appt','task','user','event') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `tag` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `checklists1`
--

DROP TABLE IF EXISTS `checklists1`;
CREATE TABLE `checklists1` (
  `checklist_id` int unsigned NOT NULL,
  `checklist_name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `checklist_link` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `checklist_status` enum('complete','incomplete') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'incomplete'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `client_upload_batches`
--

DROP TABLE IF EXISTS `client_upload_batches`;
CREATE TABLE `client_upload_batches` (
  `id` bigint unsigned NOT NULL,
  `batch_key` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'minted by the upload page once per run, ^[A-Za-z0-9_-]{16,40}$. utf8mb4_bin ON PURPOSE (case-sensitive key, the lib/token convention). Not a capability: source + case_id + contact_id must match on every call',
  `source` enum('docreq','portal') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'docreq = public/docReq.html; portal = public/portal/docs.html. App-validated (sql_mode is not strict)',
  `case_id` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'cases.case_id, canonical (no FK on purpose: a merged/deleted case keeps its batch history)',
  `contact_id` int unsigned DEFAULT NULL COMMENT 'portal: the authenticated uploader (contacts.contact_id); docreq: NULL (the public page does not know who)',
  `comment` text COLLATE utf8mb4_general_ci COMMENT 'the last non-blank client note seen for the batch (landed calls and the final upload-complete)',
  `files` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'JSON array [{name, item_id, item_name, landed_at}], one entry per landed call, capped at 200 (file_count keeps counting). The page''s close rewrites it as the merged list (landed first, then names only the page reported). On storage that hands out keys an entry also holds key, source, placement (case|unsorted), orig (the name the client''s file had; name is then the registered one) and document_id - or, while the file is not registered, error (and gone / transient). services/clientUploadKeyService.js',
  `file_count` int unsigned NOT NULL DEFAULT '0' COMMENT 'files reported for the batch — keeps counting past the files cap',
  `opened_at` datetime NOT NULL COMMENT 'UTC. First landed call (or the close, when every landed call was lost)',
  `last_landed_at` datetime NOT NULL COMMENT 'UTC. The quiet clock: an unclosed row quiet for 10 min is swept as lost',
  `closed_at` datetime DEFAULT NULL COMMENT 'UTC. Set by the page''s upload-complete, or by the sweep when it claims a lost row. A closed row refuses further landed calls (the page mints a new key per run)',
  `closed_by` enum('client','sweep') COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'client = the page finished (its upload-complete arrived); sweep = the page never finished — the notice says so',
  `claimed_at` datetime DEFAULT NULL COMMENT 'UTC. The completion claim (page close or sweep); older than 15 min without notified_at = the claimer died, re-claimable by the sweep',
  `notified_at` datetime DEFAULT NULL COMMENT 'UTC. The completion phase ran (notice + `docs` log row) — the exactly-once guard'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Upload-page batches (docs intake S3): files reported as they land, closed by the page or swept as lost after 10 quiet minutes — one completion (notice + docs log row) per row. services/clientUploadBatchService';

-- --------------------------------------------------------

--
-- Table structure for table `code_run_confirms`
--

DROP TABLE IF EXISTS `code_run_confirms`;
CREATE TABLE `code_run_confirms` (
  `id` bigint NOT NULL,
  `run_id` bigint NOT NULL COMMENT 'admin_audit_log.id of the sealed run (tool code_box) the confirmation is for; no foreign key',
  `seq` smallint NOT NULL COMMENT '1, 2, … within the run. UNIQUE with run_id: it is what makes the per-run cap exact under two mints at once',
  `user_id` int NOT NULL COMMENT 'users.user — the run''s owner, who was asked and said yes',
  `method` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the HTTP method of the confirmed request, upper case',
  `path` varchar(2048) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the address of the confirmed request as sent, query string included — the record; the comparison is on path_sha256',
  `path_sha256` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of path, compared exactly when the token is spent',
  `body_sha256` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the JSON text of the confirmed request''s body (of the empty string when it has none). The body itself is not kept',
  `label` varchar(120) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'what the person was told the request does (lib/codeRunRules.js CONFIRM label), as shown',
  `token_sha256` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the token. The token is random, single use and never stored',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the person confirmed (UTC). A token older than two minutes is not good',
  `used_at` datetime DEFAULT NULL COMMENT 'set by the request that spent the token (UTC). Set back to NULL only when that request was answered with the password step-up or the closed-office question, inside the same two minutes. NULL = not spent'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Snippet box S2c (ref/MCP_OAUTH_DESIGN.md §13.4): one row per confirmation a person gave to ONE request of a sealed code run that reaches outside. Single use (used_at), good for two minutes; holds a hash of the token, never the token. Written by lib/codeRunConfirm.js only. Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `comm_consent_events`
--

DROP TABLE IF EXISTS `comm_consent_events`;
CREATE TABLE `comm_consent_events` (
  `id` bigint unsigned NOT NULL,
  `channel` enum('email','sms') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'sms | email: the channel of the destination (MMS is recorded as sms, optoutService.CHANNELS). Picks the scope vocabulary: sms has all + topics, email has marketing + topics',
  `destination` varchar(254) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'normalized: 10 digits (contactPhoneService.normalizePhone) | trimmed lowercased address (contactEmailService.normalizeEmail)',
  `scope` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'sms: all | topic; email: marketing | topic. There is NO email all (D18: an email opt-out is marketing-only)',
  `action` enum('opt_out','opt_in') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'opt_out | opt_in (app-validated, optoutService.ACTIONS). Sets comm_consent_state.state to opted_out | opted_in when (occurred_at, id) is newest. An opt_in is recorded by staff (a signed-in user; automation and API keys are refused), by the preference page, or by an SMS START keyword while the number is opted out; providers and imports only opt out',
  `source` varchar(32) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'staff | unsub_page | one_click | pref_page | sms_keyword | sms_review | provider_optout | provider_bounce | provider_complaint | import | web_form | migration | row_replace (app-validated, optoutService.SOURCES)',
  `provider_event_id` varchar(128) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'dedup key with source (uk_source_event): a provider event id, or migration:phone|email:<row id>; NULL never collides',
  `occurred_at` datetime(3) NOT NULL COMMENT 'UTC; when it happened (provider time when known). Orders the state: (occurred_at, id) newest wins',
  `contact_id` int unsigned DEFAULT NULL COMMENT 'best-effort attribution at the time — consent belongs to the destination, not the contact',
  `line_number` char(10) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'SMS: the firm line it arrived on / was sent from',
  `send_ref` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'campaign_results id / provider message id',
  `evidence` json DEFAULT NULL COMMENT 'proof: row_id, via (casey + draft_id), ip, user_agent, keyword text, raw inbound body, consent wording, form id …',
  `actor_user_id` int DEFAULT NULL COMMENT 'users.user of a staff change; NULL for automation / provider / migration',
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Consent ledger (the proof). Append-only: never updated, never deleted. ONE writer: optoutService.recordConsent';

-- --------------------------------------------------------

--
-- Table structure for table `comm_consent_state`
--

DROP TABLE IF EXISTS `comm_consent_state`;
CREATE TABLE `comm_consent_state` (
  `channel` enum('email','sms') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'sms | email, as comm_consent_events.channel (MMS is sms). Primary key (channel, destination, scope)',
  `destination` varchar(254) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'same normalization as comm_consent_events.destination',
  `scope` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'as comm_consent_events.scope: sms all | topic, email marketing | topic (no email all, D18). A send reads sms all (every text) and email marketing (marketing mail only), plus the topic row of a topic send. A row exists only for a scope an event has set',
  `state` enum('opted_out','opted_in') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'opted_out | opted_in: the newest decision by (occurred_at, id). opted_out blocks a send that checks this scope. An opt_in topic (comm_topics.consent_model) sends ONLY to a destination whose topic row is opted_in, so no row = not sendable there; an opt_out topic sends unless opted_out',
  `occurred_at` datetime(3) NOT NULL COMMENT 'occurred_at of the event that set this row',
  `last_event_id` bigint unsigned NOT NULL COMMENT 'comm_consent_events.id that set this row; an event wins only if (occurred_at, id) is newer',
  `updated_at` datetime(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Current consent per (channel, destination, scope) — THE truth sends read (D2 a). contact_phones.sms_optout / contact_emails.email_optout cache the sms all / email marketing rows for one release. Written ONLY by optoutService.recordConsent';

-- --------------------------------------------------------

--
-- Table structure for table `comm_tag_events`
--

DROP TABLE IF EXISTS `comm_tag_events`;
CREATE TABLE `comm_tag_events` (
  `id` bigint unsigned NOT NULL COMMENT 'Surrogate key; the order of events',
  `kind` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'As comm_tag_links.kind',
  `conv_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'As comm_tag_links.conv_key',
  `tag_id` int NOT NULL COMMENT 'comm_tags.id',
  `action` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'set | removed. App-validated',
  `user` tinyint NOT NULL COMMENT 'users.user of the person who did it',
  `at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Who put a tag on a conversation or took it off, and when: append-only, one row per real change, written in the same transaction as comm_tag_links. A repeat that changed nothing writes none';

-- --------------------------------------------------------

--
-- Table structure for table `comm_tag_links`
--

DROP TABLE IF EXISTS `comm_tag_links`;
CREATE TABLE `comm_tag_links` (
  `kind` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'What sort of conversation conv_key names: email | message | phone (services/commTagService.js). App-validated',
  `conv_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The conversation. email: mail_messages.thread_key, as stored (same collation, so two keys that are one conversation to the mail list are one here). message: mail_messages.id in digits, for a message with no thread_key — it is its own conversation; a kind of its own because a sender chooses the text of a thread_key. phone (not written yet): phone_event_log.line_number, a vertical bar, other_party. No FK: the messages may be pruned',
  `tag_id` int NOT NULL COMMENT 'comm_tags.id',
  `set_by` tinyint NOT NULL COMMENT 'users.user of the person who put it on. Setting a tag that is already there changes nothing here',
  `set_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When it was put on (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The tags a conversation carries now: one row per conversation and tag, shared by everyone who can read the conversation. Taking a tag off deletes the row; comm_tag_events keeps who and when';

-- --------------------------------------------------------

--
-- Table structure for table `comm_tags`
--

DROP TABLE IF EXISTS `comm_tags`;
CREATE TABLE `comm_tags` (
  `id` int NOT NULL COMMENT 'Surrogate key',
  `name` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'As typed, trimmed, 1–30 characters, at least one of them visible and none hidden (app-validated). Unique without regard to letter case or accents; general_ci also holds any two emoji equal, so a fire and a rocket before the same word are one name',
  `colour` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'A key of the fixed palette in lib/commTagPalette.js, never CSS. The page paints a key it does not know as gray',
  `created_by` tinyint NOT NULL COMMENT 'users.user of the person who added it to the list',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When it was added (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The firm''s one shared list of conversation tags (Comms). Everyone sees every tag; any signed-in person may add one. Never deleted or renamed by the app today. Separate from Gmail labels (mail_messages.gmail_labels)';

-- --------------------------------------------------------

--
-- Table structure for table `comm_topics`
--

DROP TABLE IF EXISTS `comm_topics`;
CREATE TABLE `comm_topics` (
  `topic_key` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'scope name a consent row / send uses for this topic; [a-z0-9_]{1,40} (optoutService interpolates it into SQL, the shape is load-bearing)',
  `channel` enum('email','sms') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the one channel this topic belongs to; a marketing send on another channel treats the topic as unknown (blocked)',
  `label` varchar(100) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'shown on the preference page (P3)',
  `description` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'shown on the preference page (P3)',
  `consent_model` enum('opt_out','opt_in') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'opt_out: sendable unless opted out; opt_in: sendable ONLY with state(topic)=opted_in (marketing SMS, D1)',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = retired: a marketing send naming it is blocked for every destination (fail closed)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='YisraMail marketing topics (config-as-data). Read only through services/optoutService.js';

-- --------------------------------------------------------

--
-- Table structure for table `comm_unsub_tokens`
--

DROP TABLE IF EXISTS `comm_unsub_tokens`;
CREATE TABLE `comm_unsub_tokens` (
  `token` char(22) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'lib/token.js base62; the bearer in /u/<token> (landing origin). Never expires (CAN-SPAM: works >= 30 days after the send; kept forever)',
  `channel` enum('email') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'email' COMMENT 'email only: SMS opt-out is a keyword (P2), never a link',
  `destination` varchar(254) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'normalized address (contactEmailService.normalizeEmail) — the consent subject every /u/ action records against',
  `topic_key` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'comm_topics.topic_key of the send; the one-click POST opts out of THIS (D4). A topic deleted since mint falls back to scope marketing',
  `campaign_id` int DEFAULT NULL COMMENT 'campaigns.id of the campaign send that minted it. NULL = a triggered promotional send (campaignService.sendPromotional, C7: one recipient, no campaign row, contact_id attributed) or a test/smoke mint',
  `contact_id` int unsigned DEFAULT NULL COMMENT 'best-effort attribution at mint; consent belongs to the destination, not the contact',
  `send_ref` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'campaign_results id / provider message id passed at mint; copied onto the consent event (comm_consent_events.send_ref)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC mint time',
  `used_at` datetime DEFAULT NULL COMMENT 'UTC first POST (one-click or page form); the link keeps working after',
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id the send that minted this token spoke for; NULL = the firm. STAMPED at mint (unsubService), never derived: /u/<token> names this brand (name, address, phone) and a note left there says so. Consent itself is not per brand: an opt-out is global. No FK: brands are deactivated, never deleted'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Per-recipient email unsubscribe capability (one per marketing send). Minted only by services/unsubService.mintUnsubToken; every consent change it carries goes through optoutService.recordConsent';

-- --------------------------------------------------------

--
-- Table structure for table `comms_eval_items`
--

DROP TABLE IF EXISTS `comms_eval_items`;
CREATE TABLE `comms_eval_items` (
  `media_id` bigint unsigned NOT NULL COMMENT 'comms_media.id (kind call_recording) in the S0 evaluation sample',
  `stratum` varchar(4) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'S1..S7 — the rubric §1 stratum it was drawn for',
  `seed` varchar(32) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the selection seed (ORDER BY SHA2(id + seed)); fixed before the draw',
  `audio_s` int unsigned DEFAULT NULL COMMENT 'ESTIMATED audio length at draw time, seconds: comms_media.bytes ÷ the provider byte rate (rubric amendment A1) — the review windows are drawn inside it',
  `added_by` tinyint NOT NULL COMMENT 'users.user (SU) who inserted it',
  `added_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Comms archive S0 evaluation sample (lane D). Ids only — never call content';

-- --------------------------------------------------------

--
-- Table structure for table `comms_eval_reviews`
--

DROP TABLE IF EXISTS `comms_eval_reviews`;
CREATE TABLE `comms_eval_reviews` (
  `id` bigint unsigned NOT NULL,
  `reviewer_id` tinyint NOT NULL COMMENT 'users.user',
  `media_id` bigint unsigned NOT NULL COMMENT 'comms_eval_items.media_id',
  `stage` varchar(16) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'transcript | transcript_alt | summary — app-validated',
  `scores` json NOT NULL COMMENT 'validated: numbers, booleans, enum tags only (commsEvalService.validateScores)',
  `transcript_seen_at` datetime DEFAULT NULL COMMENT 'UTC; first time this reviewer was served the transcript — the noise tag is frozen from then on (blind rule)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Comms archive S0 evaluation scores (lane D). Never call content';

-- --------------------------------------------------------

--
-- Table structure for table `comms_media`
--

DROP TABLE IF EXISTS `comms_media`;
CREATE TABLE `comms_media` (
  `id` bigint unsigned NOT NULL,
  `channel` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'phone | mail — app-validated',
  `kind` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'call_recording | voicemail | mms_file | stt_raw | mail_raw | mail_attachment — app-validated',
  `source_table` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'phone_event_log (calls, MMS, Quo voicemails) | rc_message (RC voicemails: source_id = the RC message id — no call row) | comms_media (stt_raw: source_id = the parent row) | mail_messages',
  `source_id` bigint unsigned NOT NULL COMMENT 'id in source_table',
  `part` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'provider recording / attachment id; '''' = placeholder before the provider lists any. Discovery tests existence on (source_table, source_id, kind) REGARDLESS of part — a recovered placeholder changes its part, so the unique key alone would re-insert it. stt_raw: the transcript''s source — ''quo'', the RC AudioTranscription attachment id, ''assemblyai'' (diarized; S2) or ''assemblyai-mc'' (multichannel; S2)',
  `provider` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'ringcentral | quo — phone_event_log.provider',
  `channel_id` int unsigned DEFAULT NULL COMMENT 'phone_lines.id / mailboxes.id — the grant anchor (mailboxService.getAccess). NULL = the source line is not a phone_lines row (orphan), or an RC voicemail left with no to-number (who may see it: S4)',
  `party` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'other party (10-digit) for phone — the log-style read-time anchor',
  `object_name` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'name inside comms_archive_bucket (ids only, design §4); NULL until archived',
  `mime` varchar(128) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'content-type as stored (allowlisted at fetch)',
  `bytes` bigint unsigned DEFAULT NULL,
  `sha256` char(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'hex sha256 of the stored bytes, computed in flight (or by re-hash on adopt)',
  `duration_s` int unsigned DEFAULT NULL COMMENT 'measured media length in seconds: the STT vendor''s audio_duration, written by the transcribe sweep (S2); NULL until transcribed',
  `audio_channels` tinyint unsigned DEFAULT NULL COMMENT 'channel count read from the archived file''s header by the transcribe sweep (S2); NULL until read',
  `captured_at` datetime DEFAULT NULL COMMENT 'provider time of the call/message, UTC wall clock (pool convention). Phone calls: raw_extra.started_at, else phone_event_log.processed_at when started_at is blank (tsi: rows). RC voicemails: the message creationTime. stt_raw: the parent''s. The cliff clock',
  `state` varchar(16) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending' COMMENT 'pending | archived | none | gone | failed | purged — app-validated (design §5)',
  `restricted` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = SU/SS-only visibility (Restrict, design §8)',
  `attempts` int unsigned NOT NULL DEFAULT '0' COMMENT 'provider-side attempts only — our-side failures (bucket, auth, no line) never charge it',
  `next_attempt_at` datetime DEFAULT NULL COMMENT 'UTC; NULL = due now. Also the sweep''s per-row lease: a claim sets it ahead, so a crashed tick''s rows come back when it passes',
  `last_error` varchar(1000) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `archived_at` datetime DEFAULT NULL,
  `purged_at` datetime DEFAULT NULL,
  `purged_by` tinyint DEFAULT NULL COMMENT 'users.user',
  `purge_reason` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Comms archive registry (ref/COMMS_ARCHIVE_DESIGN.md). One row per archived file. Never deleted — purge clears content and stamps purged_*';

-- --------------------------------------------------------

--
-- Table structure for table `comms_no_transcribe`
--

DROP TABLE IF EXISTS `comms_no_transcribe`;
CREATE TABLE `comms_no_transcribe` (
  `id` int unsigned NOT NULL,
  `phone` char(10) COLLATE utf8mb4_general_ci NOT NULL COMMENT '10 digits — matched against the last 10 digits of comms_media.party',
  `note` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_by` tinyint DEFAULT NULL COMMENT 'users.user',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Numbers whose calls are archived but never transcribed or summarised (P6). SU / SS maintain it (R9); adding a number later does not touch existing transcripts — Restrict or Purge does';

-- --------------------------------------------------------

--
-- Table structure for table `comms_redo`
--

DROP TABLE IF EXISTS `comms_redo`;
CREATE TABLE `comms_redo` (
  `transcript_id` bigint unsigned NOT NULL COMMENT 'comms_transcripts.id sent back to be transcribed again (POST /api/comms-archive/redo). Written in the same transaction as the row''s flip to pending; deleted when the new transcript is stored (a stale one is harmless) and by purge',
  `requested_at` datetime NOT NULL COMMENT 'UTC. The transcribe sweep submits marked rows first, retires the old vendor JSON just before the new POST, and counts only main-job failures since this',
  `requested_by` tinyint DEFAULT NULL COMMENT 'users.user of the SU who asked',
  `prev_model` varchar(48) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'comms_transcripts.stt_model of the transcript being redone. The old text stays (hidden) in the row until the new one is stored; a redo that ends failed or skipped is RESTORED to transcribed with this model (the submit overwrote stt_model)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Comms archive S2c-2: transcripts being redone. A side table because comms_transcripts cannot take an ADD COLUMN without ALGORITHM=COPY (its FULLTEXT index refuses INSTANT and INPLACE — ref/COMMS_ARCHIVE_DESIGN.md §5, the schema landmine). Ids and times only';

-- --------------------------------------------------------

--
-- Table structure for table `comms_stt_jobs`
--

DROP TABLE IF EXISTS `comms_stt_jobs`;
CREATE TABLE `comms_stt_jobs` (
  `id` bigint unsigned NOT NULL,
  `transcript_id` bigint unsigned NOT NULL COMMENT 'comms_transcripts.id the job was submitted for',
  `media_id` bigint unsigned NOT NULL COMMENT 'comms_media.id (denormalised)',
  `vendor` varchar(16) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'assemblyai',
  `role` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'main (the transcript row''s variant) | alt (the sample-mode variant)',
  `variant` varchar(16) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'diarize | multichannel',
  `job_ref` varchar(191) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the vendor''s job id. NULL = no id came back: the vendor MAY hold a job we never got an id for (state unknown — searched for by url_sha256)',
  `state` varchar(16) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'unknown | submitted | completed | error | lost | drift | orphan | refused — app-validated. WRITE-AHEAD: every row is inserted as unknown BEFORE its POST and resolved from the answer, so a process death mid-POST still leaves the spend and the search. drift = a 2xx we could not read; lost = the vendor 404ed it; orphan = an unknown found again in the vendor list; refused = the vendor definitely took nothing (a 4xx, 500) — est 0',
  `post_status` smallint DEFAULT NULL COMMENT 'HTTP status the POST answered; 0 = no answer (timeout / network); NULL = written ahead, no answer recorded (the process ended mid-POST)',
  `url_sha256` char(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'sha256 of the signed audio_url sent (one URL per POST, so unique per job) — never the URL (a bearer link); kept while the vendor may hold a job we cannot name',
  `est_cents` decimal(10,4) NOT NULL COMMENT 'estimated cost at submit — counted until the billed cost is known',
  `cost_cents` decimal(10,4) DEFAULT NULL COMMENT 'billed cost (vendor audio_duration × the price card) once completed',
  `submitted_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC; the monthly cap sums every job by this',
  `finished_at` datetime DEFAULT NULL,
  `deleted_at` datetime DEFAULT NULL COMMENT 'UTC; the vendor CONFIRMED the delete (2xx or 404). NULL with a job_ref and no live use = a delete still owed — retried with backoff; the vendor''s 30-day TTL is the backstop',
  `delete_attempts` smallint unsigned NOT NULL DEFAULT '0',
  `delete_after` datetime DEFAULT NULL COMMENT 'UTC; next delete (or orphan search) not before this',
  `last_error` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Every STT vendor job ever submitted (comms archive S2): the spend ledger behind the monthly cap and the per-job owed-delete list. Ids and money only — never content; purge leaves it';

-- --------------------------------------------------------

--
-- Table structure for table `comms_summaries`
--

DROP TABLE IF EXISTS `comms_summaries`;
CREATE TABLE `comms_summaries` (
  `id` bigint unsigned NOT NULL,
  `transcript_id` bigint unsigned NOT NULL COMMENT 'comms_transcripts.id — the summary itself is written there (summary, summary_text, …); this row is only the work queue',
  `state` varchar(16) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending' COMMENT 'pending | calling | done | skipped | failed — app-validated. calling = a model call in flight (written AHEAD of it, so the monthly cap counts est_cents even if the process dies mid-call)',
  `skip_reason` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'restricted (back to pending once unrestricted) | short | empty | no_speech | not_transcribed | refused | purged',
  `model` varchar(48) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the model of the latest call',
  `effort` varchar(8) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `est_cents` decimal(10,4) DEFAULT NULL COMMENT 'estimated cost of the call in flight; the cap counts it while state = calling (ai_calls holds the billed cost)',
  `attempts` int unsigned NOT NULL DEFAULT '0' COMMENT 'failed calls (timeout, 5xx, unusable output) — our-side stops (cap, credential, configuration) never charge it',
  `next_attempt_at` datetime DEFAULT NULL COMMENT 'UTC; NULL = due now. Also the per-row lease',
  `last_error` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'codes and reasons only — NEVER model output or transcript text',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='AI summary work queue, one row per transcript (comms archive S3). No content — that is on comms_transcripts';

-- --------------------------------------------------------

--
-- Table structure for table `comms_summary_guides`
--

DROP TABLE IF EXISTS `comms_summary_guides`;
CREATE TABLE `comms_summary_guides` (
  `transcript_id` bigint unsigned NOT NULL COMMENT 'comms_transcripts.id. One row = the CURRENT guide: a staff request (POST /api/comms-archive/media/:id/resummarize) replaces it. It drives EVERY later summary of this transcript (bulk and transcript redos included); purge deletes it',
  `model` varchar(48) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the summary model asked for (claude-sonnet-5-5 | claude-haiku-5-5 — app-validated); overrides comms_summary_model for this transcript',
  `note` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'a staff hint about the call''s context, sent to the model as UNTRUSTED input (escaped, inside the user turn) — never a source for quotes or names. NULL = no note; a new request without a note clears it. Content: purge deletes the row; Restrict hides it with the summary',
  `note_by` tinyint DEFAULT NULL COMMENT 'users.user who wrote the note (NULL with no note)',
  `requested_at` datetime NOT NULL COMMENT 'UTC; the latest request. The summarize sweep runs a pending guide first',
  `requested_by` tinyint NOT NULL COMMENT 'users.user who asked',
  `version` int unsigned NOT NULL DEFAULT '1' COMMENT 'bumped on every request: the identity of a request (requested_at is seconds-precise, two requests can share it). The sweep''s write-ahead and its outcome stamp are conditional on the version it read',
  `outcome` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'NULL = pending (summary_pending) | done | failed | skipped — app-validated; set by the summarize sweep',
  `outcome_at` datetime DEFAULT NULL COMMENT 'UTC'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Comms archive S3c: the model + staff note a transcript''s summary is made with. A side table because both redo modes delete comms_summaries rows';

-- --------------------------------------------------------

--
-- Table structure for table `comms_transcripts`
--

DROP TABLE IF EXISTS `comms_transcripts`;
CREATE TABLE `comms_transcripts` (
  `id` bigint unsigned NOT NULL,
  `media_id` bigint unsigned NOT NULL COMMENT 'comms_media.id — a call_recording or voicemail. Visibility is the PARENT''s: every reader JOINs comms_media (restricted, channel_id) — Restrict hides derived text (R9); nothing is copied here',
  `phone_event_id` bigint unsigned DEFAULT NULL COMMENT 'phone_event_log.id — denormalised for joins; NULL for an RC voicemail (source_table rc_message: no call row)',
  `state` varchar(16) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending' COMMENT 'pending | transcribing | transcribed | summarized | skipped | failed | purged — app-validated (design §5)',
  `skip_reason` varchar(32) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'short | no_transcribe | over_cap | policy',
  `stt_vendor` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'assemblyai',
  `stt_model` varchar(48) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'model + variant of the canonical transcript, e.g. universal-3-5-pro+diarize',
  `stt_job_ref` varchar(191) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'vendor transcript id (canonical variant)',
  `alt_job_ref` varchar(191) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'sample mode only: vendor id of the other Quo-stereo variant — stored as an stt_raw child (part assemblyai-mc or assemblyai), never in this row',
  `language` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `speakers` tinyint unsigned DEFAULT NULL,
  `segments` json DEFAULT NULL COMMENT '[{s:speaker,a:start_s,b:end_s,t:text}] — s is A, B… (diarized) or ch1, ch2… (multichannel)',
  `full_text` mediumtext COLLATE utf8mb4_general_ci,
  `summary` json DEFAULT NULL COMMENT 'schema in COMMS_ARCHIVE_DESIGN §6.4',
  `summary_text` text COLLATE utf8mb4_general_ci,
  `summary_model` varchar(48) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `ai_call_ids` json DEFAULT NULL COMMENT 'ai_calls.id of every summary attempt — purge clears their request_excerpt/response',
  `grounding_dropped` smallint unsigned DEFAULT NULL,
  `est_audio_s` int unsigned DEFAULT NULL COMMENT 'audio length estimated from the archived file''s header before submit (the P6 gate and the caps); comms_media.duration_s holds the vendor''s measured length',
  `stt_cost_cents` decimal(10,4) DEFAULT NULL COMMENT 'total STT spend for this row: every vendor job ever submitted for it (comms_stt_jobs — resubmits and the sample variant included), the billed cost once a job completed, its estimate otherwise. Kept in step with the ledger; never cleared — cost is not content, purge leaves it',
  `llm_cost_cents` decimal(10,4) DEFAULT NULL,
  `cap_released_by` tinyint DEFAULT NULL COMMENT 'users.user who released an over_cap skip (SU console — design §6.5)',
  `attempts` int unsigned NOT NULL DEFAULT '0' COMMENT 'vendor-side failures only — our-side failures (storage, signing, auth, cap) never charge it',
  `next_attempt_at` datetime DEFAULT NULL COMMENT 'UTC; NULL = due now. Also the per-row lease and the poll schedule',
  `last_error` varchar(1000) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `submitted_at` datetime DEFAULT NULL COMMENT 'UTC; the current vendor job was submitted',
  `transcribed_at` datetime DEFAULT NULL COMMENT 'UTC; month-to-date STT cost (the monthly cap) sums on it',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Transcript + AI summary per archived call recording / voicemail (ref/COMMS_ARCHIVE_DESIGN.md §5). Never broader than its comms_media row: readers JOIN it';

-- --------------------------------------------------------

--
-- Table structure for table `contact_addresses`
--

DROP TABLE IF EXISTS `contact_addresses`;
CREATE TABLE `contact_addresses` (
  `id` int unsigned NOT NULL,
  `contact_id` int unsigned NOT NULL,
  `address1` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `address2` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `city` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `state` char(2) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `zip` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `country` char(2) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'US',
  `label` enum('Home','Work','Mailing','Other') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Home',
  `is_primary` tinyint(1) NOT NULL DEFAULT '0',
  `verified` tinyint(1) NOT NULL DEFAULT '0',
  `start_date` date DEFAULT NULL,
  `end_date` date DEFAULT NULL,
  `end_reason` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `notes` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `created_by` int NOT NULL DEFAULT '0',
  `updated_by` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `is_primary_uniq` int unsigned GENERATED ALWAYS AS (if(((`is_primary` = 1) and (`end_date` is null)),`contact_id`,NULL)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contact_emails`
--

DROP TABLE IF EXISTS `contact_emails`;
CREATE TABLE `contact_emails` (
  `id` int unsigned NOT NULL,
  `contact_id` int unsigned NOT NULL,
  `email` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` enum('Personal','Work','Other') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Personal',
  `is_primary` tinyint(1) NOT NULL DEFAULT '0',
  `email_optout` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'messaging consent: 1 = opted out of email. THE consent flag (services/optoutService.js); only the active row (end_date IS NULL) counts; automation refuses, staff sends warn',
  `verified` tinyint(1) NOT NULL DEFAULT '0',
  `start_date` date DEFAULT NULL,
  `end_date` date DEFAULT NULL,
  `end_reason` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `notes` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `created_by` int NOT NULL DEFAULT '0',
  `updated_by` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `is_primary_uniq` int unsigned GENERATED ALWAYS AS (if(((`is_primary` = 1) and (`end_date` is null)),`contact_id`,NULL)) VIRTUAL,
  `email_active_uniq` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (if((`end_date` is null),`email`,NULL)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contact_phones`
--

DROP TABLE IF EXISTS `contact_phones`;
CREATE TABLE `contact_phones` (
  `id` int unsigned NOT NULL,
  `contact_id` int unsigned NOT NULL,
  `phone` char(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` enum('Mobile','Home','Work','Office','Fax','Other') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Mobile',
  `is_primary` tinyint(1) NOT NULL DEFAULT '0',
  `sms_optout` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'messaging consent: 1 = opted out of SMS/MMS. THE consent flag (services/optoutService.js); only the active row (end_date IS NULL) counts; automation refuses, staff sends warn',
  `mms_capable` tinyint(1) NOT NULL DEFAULT '1',
  `verified` tinyint(1) NOT NULL DEFAULT '0',
  `start_date` date DEFAULT NULL,
  `end_date` date DEFAULT NULL,
  `end_reason` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `notes` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `created_by` int NOT NULL DEFAULT '0',
  `updated_by` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `is_primary_uniq` int unsigned GENERATED ALWAYS AS (if(((`is_primary` = 1) and (`end_date` is null)),`contact_id`,NULL)) VIRTUAL,
  `phone_active_uniq` char(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (if((`end_date` is null),`phone`,NULL)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contact_relation_types`
--

DROP TABLE IF EXISTS `contact_relation_types`;
CREATE TABLE `contact_relation_types` (
  `type_code` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `forward_label` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `reverse_label` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `is_symmetric` tinyint(1) NOT NULL DEFAULT '0',
  `allowed_statuses` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `allowed_end_reasons` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `sort_order` smallint NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contact_relations`
--

DROP TABLE IF EXISTS `contact_relations`;
CREATE TABLE `contact_relations` (
  `id` int unsigned NOT NULL,
  `contact_a_id` int unsigned NOT NULL,
  `contact_b_id` int unsigned NOT NULL,
  `type_code` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `status` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `start_date` date DEFAULT NULL,
  `end_date` date DEFAULT NULL,
  `end_reason` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `notes` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `created_by` int NOT NULL DEFAULT '0',
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `chk_no_self` CHECK ((`contact_a_id` <> `contact_b_id`))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contact_role_types`
--

DROP TABLE IF EXISTS `contact_role_types`;
CREATE TABLE `contact_role_types` (
  `role_code` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `attrs_schema` json DEFAULT NULL,
  `sort_order` smallint NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contact_roles`
--

DROP TABLE IF EXISTS `contact_roles`;
CREATE TABLE `contact_roles` (
  `id` int unsigned NOT NULL,
  `contact_id` int unsigned NOT NULL,
  `role` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `attrs` json DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `sort_order` smallint NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contacts`
--

DROP TABLE IF EXISTS `contacts`;
CREATE TABLE `contacts` (
  `contact_id` int unsigned NOT NULL,
  `contact_kind` varchar(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'person' COMMENT 'ENTITY axis: person|org. contact_type is a dirty free-text role label — never overload it; roles live in contact_roles',
  `contact_org_name` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `contact_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_name` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_lfm_name` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_rname` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_fname` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_mname` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_lname` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_pname` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_phone` char(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_email` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_address` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_city` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_state` char(2) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_zip` char(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_dob` date DEFAULT NULL,
  `contact_ssn` char(11) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'SSN for persons, EIN for orgs BY DESIGN — one column, two meanings; branch on contact_kind. Ordinary readable/writable column since the 2026-09-24 ruling (staff, resolver, esign templates, reports). Still refused by portal cards (client-facing) and stripped from domain-event envelopes (they outlive the row). NOT NULL but usually empty; format inconsistent (both 123456789 and 123-45-6789 occur) — strip non-digits before comparing.',
  `contact_marital_status` enum('Single','Married','Separated','Divorced','Widowed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `contact_tags` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_notes` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_google_resource_name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `contact_google_etag` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `contact_google_synced_at` datetime DEFAULT NULL,
  `contact_phone2` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_email2` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_created` datetime DEFAULT NULL,
  `contact_updated` timestamp NULL DEFAULT NULL,
  `contact_token` char(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'opaque per-contact bearer: booking prefill + video attribution; 22-char base62 via lib/token, legacy 32-hex; _bin: case-sensitive',
  `portal_enabled` tinyint(1) NOT NULL DEFAULT '1',
  `portal_session_version` int NOT NULL DEFAULT '1',
  `custom` json NOT NULL DEFAULT (json_object()) COMMENT 'Custom-field values (ref/CUSTOM_FIELDS_DESIGN.md). Keys are field_defs.field_key (cf_*, entity=contact). Written ONLY by contactService.updateContact: per-key JSON_SET/JSON_REMOVE in the same UPDATE as core columns, never read-modify-write. NEVER read or compare custom->>''$.k'' in SQL (the S3 virtual column is the only comparison surface). Never store JSON null (clear = JSON_REMOVE). Excluded by name from event envelopes, resolver and reports.',
  `cf_clio_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (json_value(`custom`, _utf8mb4'$.cf_clio_id' returning char(255) character set utf8mb4)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `contacts`
--
DELIMITER $$
CREATE TRIGGER `after_contact_update` AFTER UPDATE ON `contacts` FOR EACH ROW BEGIN
    DECLARE log_data TEXT;
    SET log_data = JSON_OBJECT();
    SET log_data = JSON_OBJECT(
        'contact_id', NEW.contact_id
    );
    -- Compare each column and add changed fields to log_data
    IF OLD.contact_type != NEW.contact_type THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_type', OLD.contact_type,
            '$.new_contact_type', NEW.contact_type);
    END IF;

    IF OLD.contact_name != NEW.contact_name THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_name', OLD.contact_name,
            '$.new_contact_name', NEW.contact_name);
    END IF;


    IF OLD.contact_pname != NEW.contact_pname THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_pref_name', OLD.contact_pname,
            '$.new_contact_pref_name', NEW.contact_pname);
    END IF;

    IF OLD.contact_phone != NEW.contact_phone THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_phone', OLD.contact_phone,
            '$.new_contact_phone', NEW.contact_phone);
    END IF;

    IF OLD.contact_email != NEW.contact_email THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_email', OLD.contact_email,
            '$.new_contact_email', NEW.contact_email);
    END IF;

    IF OLD.contact_address != NEW.contact_address THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_address', OLD.contact_address,
            '$.new_contact_address', NEW.contact_address);
    END IF;

    IF OLD.contact_city != NEW.contact_city THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_city', OLD.contact_city,
            '$.new_contact_city', NEW.contact_city);
    END IF;

    IF OLD.contact_state != NEW.contact_state THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_state', OLD.contact_state,
            '$.new_contact_state', NEW.contact_state);
    END IF;

    IF OLD.contact_zip != NEW.contact_zip THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_zip', OLD.contact_zip,
            '$.new_contact_zip', NEW.contact_zip);
    END IF;

    IF OLD.contact_dob != NEW.contact_dob THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_dob', OLD.contact_dob,
            '$.new_contact_dob', NEW.contact_dob);
    END IF;

    IF OLD.contact_ssn != NEW.contact_ssn THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_ssn', OLD.contact_ssn,
            '$.new_contact_ssn', NEW.contact_ssn);
    END IF;

    IF OLD.contact_marital_status != NEW.contact_marital_status THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_marital_status', OLD.contact_marital_status,
            '$.new_contact_marital_status', NEW.contact_marital_status);
    END IF;

    IF OLD.contact_tags != NEW.contact_tags THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_tags', OLD.contact_tags,
            '$.new_contact_tags', NEW.contact_tags);
    END IF;

    IF OLD.contact_notes != NEW.contact_notes THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_notes', OLD.contact_notes,
            '$.new_contact_notes', NEW.contact_notes);
    END IF;

    IF OLD.contact_phone2 != NEW.contact_phone2 THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_phone2', OLD.contact_phone2,
            '$.new_contact_phone2', NEW.contact_phone2);
    END IF;

    IF OLD.contact_email2 != NEW.contact_email2 THEN
        SET log_data = JSON_SET(log_data,
            '$.previous_contact_email2', OLD.contact_email2,
            '$.new_contact_email2', NEW.contact_email2);
    END IF;

    -- Insert log entry if any changes were made
    IF JSON_LENGTH(log_data) > 1 THEN
        INSERT INTO log (log_type, log_date, log_link, log_by, log_data)
        VALUES ('update', CONVERT_TZ(NOW(), 'UTC', 'America/New_York'), NEW.contact_id, 1, log_data);
    END IF;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `contact_name_insert` BEFORE INSERT ON `contacts` FOR EACH ROW SET
  NEW.contact_name = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      TRIM(REPLACE(CONCAT_WS(' ',
        NEW.contact_fname,
        COALESCE(NEW.contact_mname, ''),
        COALESCE(NEW.contact_lname, '')
      ), CONCAT(' ', ' '), ' '))),
  NEW.contact_lfm_name = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      IF(TRIM(COALESCE(NEW.contact_lname, '')) = '',
        TRIM(REPLACE(CONCAT(
          COALESCE(NEW.contact_fname, ''), ' ',
          COALESCE(NEW.contact_mname, '')
        ), CONCAT(' ', ' '), ' ')),
        REPLACE(TRIM(CONCAT(
          COALESCE(NEW.contact_lname, ''),
          ', ',
          NEW.contact_fname, ' ',
          COALESCE(NEW.contact_mname, '')
        )), CONCAT(' ', ' '), ' '))),
  NEW.contact_rname = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      REPLACE(TRIM(CONCAT_WS(' ',
        COALESCE(NEW.contact_mname, ''),
        COALESCE(NEW.contact_lname, '')
      )), CONCAT(' ', ' '), ' '))
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `contact_name_update` BEFORE UPDATE ON `contacts` FOR EACH ROW SET
  NEW.contact_name = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      TRIM(REPLACE(CONCAT_WS(' ',
        NEW.contact_fname,
        COALESCE(NEW.contact_mname, ''),
        COALESCE(NEW.contact_lname, '')
      ), CONCAT(' ', ' '), ' '))),
  NEW.contact_lfm_name = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      IF(TRIM(COALESCE(NEW.contact_lname, '')) = '',
        TRIM(REPLACE(CONCAT(
          COALESCE(NEW.contact_fname, ''), ' ',
          COALESCE(NEW.contact_mname, '')
        ), CONCAT(' ', ' '), ' ')),
        REPLACE(TRIM(CONCAT(
          COALESCE(NEW.contact_lname, ''),
          ', ',
          NEW.contact_fname, ' ',
          COALESCE(NEW.contact_mname, '')
        )), CONCAT(' ', ' '), ' '))),
  NEW.contact_rname = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      REPLACE(TRIM(CONCAT_WS(' ',
        COALESCE(NEW.contact_mname, ''),
        COALESCE(NEW.contact_lname, '')
      )), CONCAT(' ', ' '), ' '))
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `contract_template_pdfs`
--

DROP TABLE IF EXISTS `contract_template_pdfs`;
CREATE TABLE `contract_template_pdfs` (
  `template_id` int unsigned NOT NULL,
  `pdf` mediumblob NOT NULL,
  `size` int unsigned NOT NULL COMMENT 'byte length of pdf; listable without touching the blob',
  `original_name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `contract_templates`
--

DROP TABLE IF EXISTS `contract_templates`;
CREATE TABLE `contract_templates` (
  `id` int unsigned NOT NULL,
  `name` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `kind` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `template_type` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'html' COMMENT 'html = body rendered to PDF; pdf = stored source PDF filled via pdf-lib',
  `purpose` enum('esign','generate','both') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'esign' COMMENT 'esign = Send-for-Signature picker only; generate = Generate-document picker only; both = both',
  `file_subfolder` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Generated Documents' COMMENT 'Subfolder under the case Dropbox folder where generated (non-esign) output files',
  `body` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'HTML, rendered to PDF in a later phase',
  `prefill_schema` json NOT NULL COMMENT '[{key,label,type,resolver,default,required}]',
  `placement_json` json NOT NULL COMMENT '{"coord_space":"pdf_user_space","fields":[{page,x,y,w,h,type,signer}]}',
  `reminder_seq_id` int unsigned DEFAULT NULL COMMENT 'sequence_templates.id; NULL = firm default sequence',
  `completion_targets` json DEFAULT NULL,
  `reminders_off` tinyint(1) NOT NULL DEFAULT '0',
  `expiration_days` int NOT NULL DEFAULT '14',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `court_ai_log`
--

DROP TABLE IF EXISTS `court_ai_log`;
CREATE TABLE `court_ai_log` (
  `id` int NOT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `message_id` varchar(190) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'utf8mb4_general_ci — SAME as email_log.message_id since the 2026-10-05 verification (this column was utf8mb4_unicode_ci once). The explicit COLLATE utf8mb4_general_ci clauses on the court-side joins (routes/courtReview.js, services/courtRerun.js, lib/internal_functions/court.js) are no-ops kept as insurance against re-divergence',
  `ai_call_id` int DEFAULT NULL,
  `dry_run` tinyint(1) NOT NULL DEFAULT '1',
  `classification` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_number` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `resolved_case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_name` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `actions_json` json DEFAULT NULL,
  `citations_json` json DEFAULT NULL,
  `skipped_json` json DEFAULT NULL,
  `outcome` enum('executed','queued','none','error') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `review_reason` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `raw_response` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `court_doc_files`
--

DROP TABLE IF EXISTS `court_doc_files`;
CREATE TABLE `court_doc_files` (
  `id` bigint unsigned NOT NULL,
  `inbox_external_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'Storage provider''s move-stable handle of the file (Dropbox id:…). The same handle before and after the move.',
  `source` varchar(20) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'folder' COMMENT 'How the file reached us: folder (the to-sort folder) | freelook (fetched from a notice link). App-validated.',
  `content_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'Provider content hash; equal hashes = the same bytes.',
  `size_bytes` bigint unsigned DEFAULT NULL,
  `original_name` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'File name as found (show_temp-3.pdf).',
  `from_path` varchar(1024) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Where it was found.',
  `status` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'moving | filed | duplicate | review | error. App-validated. moving = the move was started and not yet confirmed.',
  `reason` varchar(60) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Why it is in review/duplicate/error: no_stamp, mixed, no_case, no_folder, name_taken, key_taken, parse_failed, …',
  `detail` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `docket_key` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'court_docket_entries.docket_key when the file identified itself.',
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `title` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'The short title used in the file name.',
  `title_source` varchar(10) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'ai | rule | human — where the title came from.',
  `filed_name` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'The name it was given.',
  `to_path` varchar(1024) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Where it was moved to. Moving it back from here undoes the filing.',
  `filed_at` datetime DEFAULT NULL COMMENT 'UTC.',
  `attempts` int unsigned NOT NULL DEFAULT '1' COMMENT 'Sweeps that have evaluated this file.',
  `last_seen_at` datetime DEFAULT NULL COMMENT 'UTC; last sweep that evaluated it.',
  `reviewed_at` datetime DEFAULT NULL COMMENT 'UTC; when a person signed off this row.',
  `reviewed_by` int DEFAULT NULL COMMENT 'users.user',
  `review_note` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='One row per file the court-document filing sweep evaluated: the move log (from_path -> to_path), what was left for a person and why, and the reviewer sign-off.';

-- --------------------------------------------------------

--
-- Table structure for table `court_docket_entries`
--

DROP TABLE IF EXISTS `court_docket_entries`;
CREATE TABLE `court_docket_entries` (
  `id` bigint unsigned NOT NULL,
  `docket_key` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'lib/courtDocName docketKey: <bare case no>#<doc no>[-<attachment no>]. The identity shared by the notice and the downloaded file.',
  `case_number` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Bare case number as in docket_key (no judge initials, adversary padded to 5 digits).',
  `doc_no` int unsigned NOT NULL,
  `att_no` int unsigned DEFAULT NULL COMMENT 'Attachment number; NULL = the main document.',
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id when the case number resolved; NULL until it does.',
  `notice_email_log_id` int DEFAULT NULL COMMENT 'email_log.id of the notice of electronic filing this entry was matched to, if any.',
  `docket_text` text COLLATE utf8mb4_general_ci COMMENT 'The notice''s docket text, as mailed.',
  `filed_date` date DEFAULT NULL COMMENT 'Court filed date (from the notice or the PDF stamp).',
  `file_id` bigint unsigned DEFAULT NULL COMMENT 'court_doc_files.id of the copy filed in the case folder; NULL = not filed yet.',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='One row per court docket document, from either source (notice email or downloaded PDF). docket_key UNIQUE is the once-per-entry claim.';

-- --------------------------------------------------------

--
-- Table structure for table `court_email_hashes`
--

DROP TABLE IF EXISTS `court_email_hashes`;
CREATE TABLE `court_email_hashes` (
  `content_hash` char(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'sha256 hex (lowercase) of normWs(subject) + LF + normWs(body) - see lib/internal_functions/court.js CONTENT DEDUPE',
  `message_id` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the OWNER: first message_id that reached court_extract with this content. Same id later = re-extract (proceeds); different id = duplicate delivery (skipped, court_ai_log duplicate_of:<owner>)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC (the pool runs UTC) - first sighting'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='court_extract content dedupe: one row per distinct court-email content hash, owned by the first message_id. No time window - ECF bodies embed the entered-on timestamp, so an identical hash means identical input.';

-- --------------------------------------------------------

--
-- Table structure for table `court_emails`
--

DROP TABLE IF EXISTS `court_emails`;
CREATE TABLE `court_emails` (
  `subject` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `count` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `court_emails2`
--

DROP TABLE IF EXISTS `court_emails2`;
CREATE TABLE `court_emails2` (
  `subject` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `count` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `court_item_policy`
--

DROP TABLE IF EXISTS `court_item_policy`;
CREATE TABLE `court_item_policy` (
  `type_id` int unsigned NOT NULL,
  `storage` enum('appt','event','none') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `attendance` enum('none','ss','ss_client','client','staff') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `blocks` enum('none','ss','firm') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `calendar` enum('ss','firm','none') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `credentials`
--

DROP TABLE IF EXISTS `credentials`;
CREATE TABLE `credentials` (
  `id` int NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `type` enum('internal','bearer','api_key','basic','oauth2') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'internal',
  `config` json DEFAULT NULL,
  `allowed_urls` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `access_token` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `refresh_token` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `access_token_expires_at` datetime DEFAULT NULL,
  `refresh_token_expires_at` datetime DEFAULT NULL,
  `last_refreshed_at` datetime DEFAULT NULL,
  `oauth_status` enum('pending_auth','connected','refresh_failed','revoked') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `oauth_state` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `oauth_pkce_verifier` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `oauth_last_error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `oauth_last_error_at` datetime DEFAULT NULL,
  `refresh_failure_count` tinyint unsigned NOT NULL DEFAULT '0',
  `verbose` tinyint(1) NOT NULL DEFAULT '0',
  `system_only` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = reserved for the one built-in integration made for this credential (today: Migadu mail). lib/credentialInjection.loadCredential returns the row only to a caller passing { system: true }; to every other caller - webhook steps, HTTP actions, hook targets, the API Tester - it reads as absent and nothing is sent. Default-refuse: a new caller is refused without opting in. Set on the Connections page (SU). 0 = an ordinary credential'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `cta_executions`
--

DROP TABLE IF EXISTS `cta_executions`;
CREATE TABLE `cta_executions` (
  `id` bigint unsigned NOT NULL,
  `cta_id` bigint unsigned NOT NULL,
  `option_value` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('running','success','failed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'running' COMMENT 'inserted running (same transaction as the claim) BEFORE step 1; running older than 15 min = crashed plan (sweep warns)',
  `plan_result` json DEFAULT NULL COMMENT 'per-step [{fn, ok, output|error, ms}], outputs truncated ~2k/step; can hold client data (e.g. lookup_contact). lib/sqlGuard SENSITIVE tier: a session key reads it only with sql.ro.sensitive',
  `responded_via` enum('link','app','api','timeout') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `responder_user_id` int DEFAULT NULL,
  `responder_ip` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `executed_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `inputs` json DEFAULT NULL COMMENT 'clicker inputs (CTA_DESIGN §12) as the plan ran with them: {name: normalized value}, defaults applied, omitted optionals absent; NULL = option declares no inputs. A public clicker''s own text; lib/sqlGuard SENSITIVE tier like plan_result: a session key reads it only with sql.ro.sensitive'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='One row per CTA plan run. Never add to QUERY_DB_ALLOWED_TABLES / WRITE_POLICY (R3)';

-- --------------------------------------------------------

--
-- Table structure for table `cta_links`
--

DROP TABLE IF EXISTS `cta_links`;
CREATE TABLE `cta_links` (
  `id` bigint unsigned NOT NULL,
  `token` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'CTA bearer (/c/<t>); 22-char base62 via lib/token; _bin: case-sensitive',
  `name` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'internal label (SU list); never shown publicly',
  `prompt` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'shown to the recipient; ESCAPED text — context_html is the only raw-HTML slot',
  `context_html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'TRUSTED HTML, same contract as decision_requests.context_html',
  `options` json NOT NULL COMMENT '[{value,label,plan:[{fn,params}],confirm_text?,result_template?,inputs?}] 1-10; value "respond" reserved; params frozen literals (no {{...}}, no _-prefixed keys) EXCEPT "[[input:name]]" binding a declared input into a param its function opens via __meta.ctaInputParams: as the whole top-level value, or inline in the text of a content (never recipient) param. inputs (CTA_DESIGN §12): [{name,label,hint?,type,required,maxlen,choices?,choice_labels?,display?,pattern?,default?}] <=10, type text|phone|email|number|enum|date|html, maxlen <=1000, hint <=200, default stored normalized; enum only: choice_labels parallel to choices (page text, the value stays the choice), display select|radio (select not stored)',
  `mode` enum('once','repeatable') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'once' COMMENT 'app-validated too (relaxed sql_mode)',
  `max_uses` int unsigned DEFAULT NULL COMMENT 'repeatable only; NULL = until expiry',
  `uses_count` int unsigned NOT NULL DEFAULT '0' COMMENT 'once: 0|1 (the claim sets 1); repeatable: guarded increment; reset to 0 by re-enable from used (else the timeout claim is dead)',
  `expires_at` datetime NOT NULL COMMENT 'UTC; always set, <=365d out. expired is DERIVED from this, never stored in status',
  `timeout_option` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'once only: option value auto-run at expiry if unused (cta_expiry_sweep claims first)',
  `protection` enum('none','password') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'none',
  `password_hash` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'bcrypt, BCRYPT_ROUNDS=12; never a user password',
  `failed_attempts` int unsigned NOT NULL DEFAULT '0' COMMENT 'cumulative wrong passwords; alerts at 20 (warning) / 100 (error); never auto-disables',
  `return_plan_result` tinyint NOT NULL DEFAULT '0' COMMENT 'JSON respond surface may include raw plan_result (agent mints)',
  `attributed_user_id` int DEFAULT NULL COMMENT 'log attribution for link/password responses (assertion by mint, not authentication); never used by timeout executions',
  `status` enum('active','used','disabled','cancelled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active' COMMENT 'used = once claimed; disabled = PATCH, reversible; cancelled = permanent (R8). expired/exhausted are derived, never stored',
  `mint_source` enum('su','workflow') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'su' COMMENT 'su: click-time check that minted_by is still an active SU (B1); workflow: no SU check',
  `source_execution_id` bigint unsigned DEFAULT NULL COMMENT 'workflow mints: the minting execution',
  `minted_by` int NOT NULL COMMENT 'users.user of the minting SU; 0 for workflow mints',
  `link_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'logService ABOUT_TYPES value set (log_link_type family), app-validated',
  `link_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'normalized like log about-links (phone 10 digits, email lowercased)',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='CTA links (ref/CTA_DESIGN.md). Never add to QUERY_DB_ALLOWED_TABLES / WRITE_POLICY (R3)';

-- --------------------------------------------------------

--
-- Table structure for table `decision_requests`
--

DROP TABLE IF EXISTS `decision_requests`;
CREATE TABLE `decision_requests` (
  `id` bigint NOT NULL,
  `token` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'decision bearer (/d/<t>); 22-char base62 via lib/token, legacy base64url; _bin: case-sensitive',
  `workflow_execution_id` bigint NOT NULL,
  `step_number` int NOT NULL,
  `resume_step` int NOT NULL,
  `recipient_kind` enum('user','contact','raw') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `recipient_user_id` int DEFAULT NULL,
  `recipient_contact_id` int DEFAULT NULL,
  `recipient_email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `recipient_phone` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `question` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `context_html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `options` json NOT NULL,
  `result_var` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `timeout_value` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `expires_at` datetime NOT NULL,
  `status` enum('pending','responded','timed_out','cancelled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending',
  `response_value` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `responded_at` datetime DEFAULT NULL,
  `responded_via` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `paired_task_id` bigint DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `default`
--

DROP TABLE IF EXISTS `default`;
CREATE TABLE `default` (
  `default_id` int NOT NULL,
  `default_response` enum('no results found') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `document_links`
--

DROP TABLE IF EXISTS `document_links`;
CREATE TABLE `document_links` (
  `id` bigint unsigned NOT NULL,
  `document_id` bigint unsigned NOT NULL,
  `link_type` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `link_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `relation` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `document_sync_roots`
--

DROP TABLE IF EXISTS `document_sync_roots`;
CREATE TABLE `document_sync_roots` (
  `id` int unsigned NOT NULL,
  `path` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `note` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT '1',
  `syncing_since` datetime DEFAULT NULL,
  `sync_cursor` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `backfill_done` tinyint(1) NOT NULL DEFAULT '0',
  `last_sync_at` datetime DEFAULT NULL,
  `last_error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `stats` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `documents`
--

DROP TABLE IF EXISTS `documents`;
CREATE TABLE `documents` (
  `id` bigint unsigned NOT NULL,
  `source` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'dropbox',
  `external_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'utf8mb4_bin ON PURPOSE — Dropbox ids are case-sensitive; never normalize this collation',
  `name` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `path` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `path_lower` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `path_hash` char(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `ext` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `mime` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `size` bigint unsigned DEFAULT NULL,
  `content_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `rev` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `server_modified` datetime DEFAULT NULL,
  `shared_link` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `title` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `doc_type` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `tags` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `ai_meta` json DEFAULT NULL,
  `status` enum('active','deleted','missing') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active',
  `pending_delete_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `domain_event_queue`
--

DROP TABLE IF EXISTS `domain_event_queue`;
CREATE TABLE `domain_event_queue` (
  `id` bigint unsigned NOT NULL,
  `event_type` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `root_id` bigint unsigned DEFAULT NULL,
  `envelope` json NOT NULL,
  `status` enum('pending','running','done','error') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending',
  `dispatches` int unsigned NOT NULL DEFAULT '0',
  `attempts` int unsigned NOT NULL DEFAULT '0',
  `claimed_at` datetime DEFAULT NULL,
  `completed_at` datetime DEFAULT NULL,
  `error_message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Scheduling AUTHORITY for split-phase trigger dispatch; the Cloud Task is only a doorbell';

-- --------------------------------------------------------

--
-- Table structure for table `email_credentials`
--

DROP TABLE IF EXISTS `email_credentials`;
CREATE TABLE `email_credentials` (
  `id` int unsigned NOT NULL,
  `email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `smtp_host` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `smtp_port` int NOT NULL,
  `smtp_user` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `smtp_pass` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `smtp_secure` tinyint(1) NOT NULL DEFAULT '1',
  `provider` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'smtp',
  `credential_id` int DEFAULT NULL,
  `from_name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `signature_html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `signature_text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `owner_user` tinyint DEFAULT NULL,
  `bulk_ok` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = a marketing (bulk) transport: never in a sender picker (campaign compose lists it apart, for marketing and over-cap campaigns only), refused by the public emailService.sendEmail, by createCampaign for an operational campaign within the cap, and as a mailbox send_credential_id; only sendEmailDirect({bulk:true}) may send from it — the campaign marketing path (C2) and an operational campaign confirmed over the cap (C1, D16: no footer, no headers). SMTP rows only; no other row may share its (smtp_host, smtp_user) and no mailbox may send through it (the sender editor refuses both). ref/YISRAMAIL_DESIGN.md §5.2, §6.1',
  `events_driver` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'names the provider driver (services/adapters/email/drivers/<name>.js) that adds its headers at send and parses its events (T2); bulk_ok rows only (emailService throws events_driver_requires_bulk otherwise). NULL = plain SMTP, no driver. Today: ses',
  `driver_config` json DEFAULT NULL COMMENT 'driver-specific settings, e.g. {"configuration_set": "yisramail-marketing"} for ses; bulk_ok rows only, cleared with the driver. NULL = the provider defaults',
  `held_at` datetime DEFAULT NULL COMMENT 'UTC time the marketing transport was HELD (C2, ref/YISRAMAIL_DESIGN.md §6.5): set by campaignService when the 24 h complaint rate passes 0.3 % or the hard-bounce rate 5 % (with >= 200 delivered), or when the provider refuses at the account level (SES sending paused). While set: every marketing send on it pauses its campaign, new marketing campaigns on it are refused (422 transport_held), the marketing test send is refused. Never cleared automatically — only the audited SU release (POST /api/campaigns/transports/:id/release, admin_audit_log tool mail_transport_release). NULL = not held',
  `held_reason` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'why the transport is held (the first trip wins — a later trip while held does not overwrite it); cleared with held_at by the SU release. NULL when not held'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `email_designs`
--

DROP TABLE IF EXISTS `email_designs`;
CREATE TABLE `email_designs` (
  `id` int unsigned NOT NULL COMMENT 'the design id; campaigns.design_id points here',
  `name` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'staff-chosen library name (trimmed, 1-255 chars, emailDesignService); not unique — the id is the identity',
  `builder` varchar(32) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'grapesjs-mjml' COMMENT 'the editor that wrote design_json (D9: GrapesJS + grapesjs-mjml); the only value written today. A design_json is meaningful only to its builder',
  `design_json` json NOT NULL COMMENT 'the builder''s project data (GrapesJS getProjectData: assets, styles, pages, symbols, dataSources). REJECTED on save unless it passes lib/emailDesignRules rules 1-9 (the C3 spike findings'' server rules) — validated, never stripped or repaired. MySQL re-orders JSON object keys on write: compare key-order-insensitively',
  `html` mediumtext COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the compiled email HTML (MJML output) the editor sent alongside design_json; validated INDEPENDENTLY of design_json (rules 7-10 — never assumed to equal compile(design_json)); holds exactly one <!-- yc:footer-slot --> marker inside <body>, where C2 injects the compliance footer (campaignService.injectFooter)',
  `text` mediumtext COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the plain-text part the editor derived; stored as sent (no rule applies). A campaign''s send derives its own text part (campaignService.textPartFor) — this copy is the library''s',
  `thumbnail_asset_id` int unsigned DEFAULT NULL COMMENT 'image_library.id of a preview image (FK by convention, no constraint — image_library soft-deletes, so a reader checks deleted_at). Nothing writes it in C3a: the API contract carries no thumbnail. NULL = none',
  `created_by` tinyint unsigned DEFAULT NULL COMMENT 'users.user of the creator (req.auth.userId; NULL for an API key without a user). Same type as campaigns.created_by',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC create time',
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC last change (a save or an archive toggle); the library list sorts by it, newest first',
  `archived` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = hidden from the default library list (GET /api/email-designs without include_archived) and refused as a new campaign''s design_id (400 design_archived); still readable by id and still the provenance of campaigns that used it. Toggled by PATCH /api/email-designs/:id {archived}. Never deleted (no delete route)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='YisraMail designs library (C3, ref/YISRAMAIL_DESIGN.md §6.3): reusable newsletter designs from the Designer editor. Written only by services/emailDesignService.js, which validates design_json AND html on every save (reject, never strip)';

-- --------------------------------------------------------

--
-- Table structure for table `email_ingest_executions`
--

DROP TABLE IF EXISTS `email_ingest_executions`;
CREATE TABLE `email_ingest_executions` (
  `id` bigint unsigned NOT NULL,
  `source_id` int unsigned DEFAULT NULL,
  `message_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `status` enum('logged','duplicate','skipped_firm_to_firm','skipped_suppression','auth_failed','validation_failed','error') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `log_id` int unsigned DEFAULT NULL,
  `email_log_id` int unsigned DEFAULT NULL,
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `metadata` json DEFAULT NULL,
  `raw_input` json DEFAULT NULL,
  `remote_ip` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `action_failure_count` int unsigned GENERATED ALWAYS AS (coalesce(json_length(json_search(json_extract(`metadata`,_utf8mb4'$.action_outcomes[*].status'),_utf8mb4'all',_utf8mb4'failed')),0)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `email_ingest_log_suppressions`
--

DROP TABLE IF EXISTS `email_ingest_log_suppressions`;
CREATE TABLE `email_ingest_log_suppressions` (
  `id` int unsigned NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `match_mode` enum('conditions','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'conditions',
  `match_config` json DEFAULT NULL,
  `match_count` int NOT NULL DEFAULT '0',
  `last_matched_at` datetime DEFAULT NULL,
  `last_modified_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `email_ingest_rule_actions`
--

DROP TABLE IF EXISTS `email_ingest_rule_actions`;
CREATE TABLE `email_ingest_rule_actions` (
  `id` int unsigned NOT NULL,
  `rule_id` int unsigned NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `position` int NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `action_type` enum('workflow','sequence','hook','internal_function','http') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `config` json NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `email_ingest_rule_changes`
--

DROP TABLE IF EXISTS `email_ingest_rule_changes`;
CREATE TABLE `email_ingest_rule_changes` (
  `id` bigint unsigned NOT NULL,
  `rule_id` int unsigned NOT NULL COMMENT 'email_ingest_rules.id. No FK: the row outlives a deleted rule',
  `change_kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'create|update|activate|deactivate|delete|duplicate|action_add|action_update|action_delete (app-validated)',
  `action_id` int unsigned DEFAULT NULL COMMENT 'the email_ingest_rule_actions row, for the action_* kinds',
  `duplicated_from_rule_id` int unsigned DEFAULT NULL COMMENT 'duplicate: the source rule',
  `actor_user_id` int DEFAULT NULL COMMENT 'users.user of a staff JWT; NULL for an API key',
  `actor_key_id` int DEFAULT NULL COMMENT 'api_keys.id of a machine caller; NULL for staff and the internal key',
  `actor_label` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the username, or api_key:<label>',
  `changed_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `definition_updated_at` datetime(3) DEFAULT NULL COMMENT 'the rule edit stamp AFTER this change; NULL for delete',
  `before_json` json DEFAULT NULL COMMENT '{rule, actions} before; NULL for create and duplicate. http url and literal header values redacted; over 256 KB a size + sha256 marker',
  `after_json` json DEFAULT NULL COMMENT '{rule, actions} after; NULL for delete. Same redaction and cap'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='APPEND-ONLY change log of email ingest rule definitions: one row per real change (the rule fields or its action rows), before and after, with the actor, written inside the edit transaction (services/ingestRuleChangeLog.js). The app never UPDATEs or DELETEs a row.';

-- --------------------------------------------------------

--
-- Table structure for table `email_ingest_rules`
--

DROP TABLE IF EXISTS `email_ingest_rules`;
CREATE TABLE `email_ingest_rules` (
  `id` int unsigned NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `position` int NOT NULL DEFAULT '0',
  `match_mode` enum('conditions','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'conditions',
  `match_config` json DEFAULT NULL,
  `transform_mode` enum('passthrough','mapper','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'passthrough',
  `transform_config` json DEFAULT NULL,
  `match_count` int NOT NULL DEFAULT '0',
  `last_matched_at` datetime DEFAULT NULL,
  `last_modified_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'NOT an edit stamp: ON UPDATE moves it on every match (the match_count bump), and an action edit never moves it. The edit stamp is definition_updated_at.',
  `definition_updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'THE EDIT STAMP: last real definition change (the rule fields or any of its action rows). Every match bumps updated_at; this column is the edit stamp. Set only by services/ingestRuleChangeLog.js, inside the edit transaction, strictly increasing; the stale-edit precondition (expected_base) compares it. Rows that predate 2026-10-27 were backfilled from updated_at (an upper bound on their last edit).'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `email_ingest_sources`
--

DROP TABLE IF EXISTS `email_ingest_sources`;
CREATE TABLE `email_ingest_sources` (
  `id` int unsigned NOT NULL,
  `name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `api_key` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `description` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_used_at` datetime DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `email_log`
--

DROP TABLE IF EXISTS `email_log`;
CREATE TABLE `email_log` (
  `id` int NOT NULL,
  `source` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `message_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `from_email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `to_email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `subject` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `body` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `attachments` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `delivery_info` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'Outbound SMTP only: JSON of what the transport said at handoff — {response, accepted, rejected, envelope}, or {error, responseCode, response, command} on the FAILED path. A row WITHOUT this proves nothing about delivery: it means the relay returned 250 and no more. response holds the relay queue id, the only handle that traces the message further. rejected can be non-empty on a RESOLVED send (nodemailer does not throw if one recipient was accepted). NULL for inbound/ingest rows and non-SMTP adapters.',
  `processed_at` datetime NOT NULL COMMENT 'MIXED wall clock BY WRITER (found 2026-10-09): ingest rows (services/emailIngestService.js — gmail-firm, mailbox-imap, siteground...) write Eastern via CONVERT_TZ(NOW(), @@session.time_zone, EST5EDT); outbound-* rows (services/adapters/email/gmail|smtp|pabbly.js) write NOW() = pool UTC. Cross-source time arithmetic is off by 4-5 h — compare within one source, or normalize per source first',
  `sent_by` tinyint DEFAULT NULL COMMENT 'Who sent this outgoing message (Follow-ups F1b, 2026-12): users.user of the signed-in staff member who typed and sent it; 0 = an automation or an API-key caller (users.user 0 = Automations); NULL = written before F1b, or a send path that states nothing (the legacy /ringcentral shims) - never read as staff or as automation. lib/sentBy.js. Outbound rows only, written by the email adapters from emailService''s sent_by; ingest rows (gmail-firm, mailbox-imap, ...) are always NULL, even mail staff sent from Gmail itself.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `entitlement_denies`
--

DROP TABLE IF EXISTS `entitlement_denies`;
CREATE TABLE `entitlement_denies` (
  `id` int unsigned NOT NULL,
  `scope` enum('firm','role','user') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'firm = everyone; role = holders of scope_ref; user = users.user scope_ref',
  `scope_ref` varchar(64) COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'empty string = firm (sentinel; NOT NULL so the UNIQUE holds); role = a users.roles SET member; user = users.user as digits',
  `item_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'public/js/featureRegistry.js key OR a firm launcher item id firm:<slug> (ui-custom S3.4) — validated at write; moreSettings/helpSupport refused (undeniable)',
  `created_by` tinyint NOT NULL COMMENT 'users.user of the writer; 0 = an x-api-key caller',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Launcher entitlement DENIES (access-control A5). Deny-only: absent = allowed; any matching row denies. Visibility-only in v2 — no route enforcement.';

-- --------------------------------------------------------

--
-- Table structure for table `entity_folders`
--

DROP TABLE IF EXISTS `entity_folders`;
CREATE TABLE `entity_folders` (
  `entity_kind` enum('case','contact') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'which table entity_id names: cases.case_id or contacts.contact_id (as a string)',
  `entity_id` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'cases.case_id (Crockford or legacy) or contacts.contact_id, per entity_kind',
  `source` varchar(20) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'dropbox' COMMENT 'documents.source vocabulary — the storage provider the folder lives in (documentSourceService)',
  `external_id` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'utf8mb4_bin ON PURPOSE — the provider''s move-stable folder handle (Dropbox id:…, case-sensitive); pairs with documents.external_id. NULL until the link resolved once',
  `path_lower` text COLLATE utf8mb4_general_ci COMMENT 'the folder''s path as the provider lowercases it — the attribution key the sync engine walks (path-prefix strategy)',
  `path_display` text COLLATE utf8mb4_general_ci COMMENT 'the folder''s path as displayed (every leading space kept)',
  `human_link` varchar(512) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the URL a person opens for the folder (Dropbox shared link). The value cases.case_dropbox held; D3b makes that column a read-through alias of this',
  `resolve_error` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'last error resolving human_link to a handle/path (prior path columns survive, as case_folder_cache did); NULL when resolved',
  `resolved_at` datetime DEFAULT NULL COMMENT 'UTC. last successful or failed resolution',
  `relink_dismissed_at` datetime DEFAULT NULL COMMENT 'UTC. staff dismissed the relink suggestion for this entity (documentSyncService relink)',
  `relink_dismissed_by` tinyint DEFAULT NULL COMMENT 'users.user who dismissed',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='One row per (entity, storage source): the folder the entity''s documents file into — handle, path, human link. Generalizes cases.case_dropbox + case_folder_cache (storage-seam D3a, 2026-11-17)';

-- --------------------------------------------------------

--
-- Table structure for table `events`
--

DROP TABLE IF EXISTS `events`;
CREATE TABLE `events` (
  `event_id` int unsigned NOT NULL,
  `event_type` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `kind` enum('hearing','meeting','deadline','conference','other') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'E0a atom: what the event IS, independent of event_type free text. NULL = unclassified. Populated by E0b (judgment-gated), not here.',
  `type_key` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'U2: calendar_item_types.type_key (by value, no FK). NULL = unresolved/raw passthrough or pre-backfill.',
  `event_link_type` enum('case','contact','case_number') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_link_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_title` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `event_date` date NOT NULL,
  `event_time` time DEFAULT NULL,
  `event_all_day` tinyint(1) NOT NULL DEFAULT '0',
  `event_length` int DEFAULT NULL,
  `event_location` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_link` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_note` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `event_status` enum('Scheduled','Completed','Canceled','Rescheduled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Scheduled' COMMENT 'U6c: Rescheduled = superseded by a successor row (paired with superseded_by_event_id + supersede_reason=''rescheduled''). Mirrors appt_status.Rescheduled. Canceled still means court-cancelled ONLY.',
  `event_resolution` enum('held','met','missed','moot','cancelled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'U3: HOW the event ended, per v0.5 §3.7. NULL = not recorded; the read layer falls back to met (deadline) / held (else) on Completed and cancelled on Canceled. No writer until U6.',
  `event_gcal` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_calendar_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_create_date` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `event_created_by` tinyint DEFAULT NULL,
  `event_updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `event_with` tinyint DEFAULT NULL COMMENT 'provider scope: users.user; NULL = firm-wide block',
  `superseded_by_event_id` int unsigned DEFAULT NULL COMMENT 'E0a atom: the event that replaced this one. NULL = this row is not superseded. No FK by convention (events carries none).',
  `supersede_reason` enum('rescheduled','duplicate') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'E0a atom: why this row was superseded. rescheduled = the court moved it; duplicate = tombstoned dedup artifact. NULL iff superseded_by_event_id IS NULL.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `feature_request_comments`
--

DROP TABLE IF EXISTS `feature_request_comments`;
CREATE TABLE `feature_request_comments` (
  `id` int unsigned NOT NULL,
  `request_id` int unsigned NOT NULL,
  `user_id` int NOT NULL,
  `parent_comment_id` int unsigned DEFAULT NULL,
  `comment` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `is_admin` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `feature_request_votes`
--

DROP TABLE IF EXISTS `feature_request_votes`;
CREATE TABLE `feature_request_votes` (
  `id` int unsigned NOT NULL,
  `request_id` int unsigned NOT NULL,
  `user_id` int NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `feature_requests`
--

DROP TABLE IF EXISTS `feature_requests`;
CREATE TABLE `feature_requests` (
  `id` int unsigned NOT NULL,
  `title` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `type` enum('bug','feature') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'feature',
  `stage` enum('considering','planning','working_on_it','implemented','future_thought','rejected') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'considering',
  `status_note` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `progress` tinyint unsigned NOT NULL DEFAULT '0',
  `is_public` tinyint(1) NOT NULL DEFAULT '1',
  `submitted_by` int NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `field_defs`
--

DROP TABLE IF EXISTS `field_defs`;
CREATE TABLE `field_defs` (
  `id` int unsigned NOT NULL,
  `entity` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'case | contact (v1 set; app-validated — sql_mode is non-strict). IMMUTABLE after create.',
  `field_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT '^cf_[a-z][a-z0-9_]{1,56}$ (60 chars max, so the S3 index name idx_<key> fits MySQL''s 64-char identifier cap) — the JSON path in <entity>.custom AND the VIRTUAL column name on the entity table (the S3 reconciler creates it). IMMUTABLE after create; must not collide with a real column (checked at create).',
  `label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `field_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'text | number | date | select | multiselect | boolean (v1 set; app-validated). Drives the S3 virtual column type (design doc §2 type map).',
  `options` json DEFAULT NULL COMMENT 'select/multiselect ONLY (NULL otherwise): [{"value","label"}]. value is the STORED form — byte-sensitive under MEMBER OF, so values are not labels. Unique case-insensitively.',
  `validation` json DEFAULT NULL COMMENT 'v1 keys: required, max_len, pattern (text), min, max (number). Enforced at write time from S2; S1 only stores it.',
  `show_when` json DEFAULT NULL COMMENT 'Conditional display, evaluated CLIENT-SIDE since S4 (2026-09-25): public/js/yc-custom-fields.js parseShowWhen/evalShowWhen; authored in the caseconfig fields builder. v1 vocabulary: ONE condition object {field, op, value?} — op eq|ne (scalar value) | in (non-empty scalar array) | not_empty|empty (no value). Any other shape VOIDS the condition (field always shown, stored value left untouched, console warning). NULL = always shown',
  `indexed` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Promotion flag for the S3 reconciler (secondary index on the virtual column). Not writable through the v1 API.',
  `list_column` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'custom_table_view S4 (2026-11-05): offer this def as a list-tab column — written by the Config fields builder checkbox "Offer as a list column"; only ACTIVE defs with this flag reach the listCases cf SELECT and the Cases Columns picker. Off by default.',
  `sort_order` smallint NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT 'active=0 is RETIREMENT — there is no hard delete. Values already stored under the key persist in the JSON by design.',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `default_value` json DEFAULT NULL COMMENT 'Optional value stamped into <entity>.custom ONCE, at record creation, by the two create chokepoints: contactService.createContact and caseService.createCase (the only INSERT INTO contacts / INTO cases in the codebase) — ref/CUSTOM_FIELDS_DESIGN.md §3. NEVER retroactive (a def gaining or changing a default affects future creates only; backfilling existing records is a deliberate one-off UPDATE). Stamped regardless of show_when (data, not display). NULL = no default; there is no "default to clear". Validated at def save through validateValue against the merged def, so a stored default always satisfies its own field; select/multiselect defaults must name an ACTIVE option at save time, though a later-retired option keeps working (writes accept retired). Holds the JSON value itself — JSON string for text/date/select, number, boolean, or ARRAY for multiselect.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Custom-fields registry (ref/CUSTOM_FIELDS_DESIGN.md). Single source of truth for admin-defined fields; read through services/fieldDefService.js (cached).';

-- --------------------------------------------------------

--
-- Table structure for table `firm_blocks`
--

DROP TABLE IF EXISTS `firm_blocks`;
CREATE TABLE `firm_blocks` (
  `block_id` int unsigned NOT NULL,
  `block_start` datetime NOT NULL,
  `block_end` datetime NOT NULL,
  `label` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `source` enum('shabbos','yom_tov','manual','rule') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'manual' COMMENT 'rule = made from the firm''s closed-days list (services/closedDaysService.js), replaced whenever the list is saved; shabbos / yom_tov = the generator before it; manual = typed in, never touched by code',
  `generated_for` date DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `followup_cursors`
--

DROP TABLE IF EXISTS `followup_cursors`;
CREATE TABLE `followup_cursors` (
  `source` varchar(32) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'mail_messages | phone_event_log | comms_transcripts',
  `last_id` bigint unsigned NOT NULL DEFAULT '0' COMMENT 'the last processed row''s id (PRIMARY KEY of the source; for comms_transcripts the id half of (updated_at, id))',
  `last_ts` datetime DEFAULT NULL COMMENT 'comms_transcripts only: updated_at (UTC) of the last processed row. NULL for the id-keyed sources',
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups: the sweep''s position per source. Written with each applied event in one transaction (exactly once); moved back only by scripts/followupsF1Migrate.js --backfill-days';

-- --------------------------------------------------------

--
-- Table structure for table `followup_digests`
--

DROP TABLE IF EXISTS `followup_digests`;
CREATE TABLE `followup_digests` (
  `id` bigint unsigned NOT NULL,
  `user_id` tinyint NOT NULL COMMENT 'users.user (FK by convention)',
  `digest_date` date NOT NULL COMMENT 'the office-local (FIRM_TIMEZONE) day this digest is for: one row per person per day',
  `state` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'claimed (a tick owns it; a claim never sent is never re-sent) | sent | failed (failed before any provider call; retried that day up to 3 attempts) | unsure (failed after the mail may have reached the provider; never retried) | closed (the office was closed when the slot came or at the tick; the day is lost) | empty (nothing to show, nothing sent) — app-validated',
  `attempts` tinyint unsigned NOT NULL DEFAULT '1',
  `claimed_at` datetime NOT NULL COMMENT 'UTC: the latest claim',
  `sent_at` datetime DEFAULT NULL COMMENT 'UTC',
  `as_of` datetime DEFAULT NULL COMMENT 'UTC: when the list was read; the next digest''s "new since your last digest" starts here',
  `shown` json DEFAULT NULL COMMENT 'what the digest showed: followup_items ids per group {due_soon, new, open, open_folded: {count, ids}, unknown_no_message: {count, ids}, expired: {count, ids}} (open_folded, F3c: the Still-open items folded into one counted line — no buttons, and not a list a digest button acts on; expired, T5: the items expiry closed since the last digest, one counted line — no buttons, not acted on either), and buttons {"<item id>": cta_links.id} when buttons were minted (F3b: the one link a digest button acts through). Written on the claimed row before the send. Ids only — no text, no address',
  `error` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'a failed, unsure, closed or stuck row: an error code or class only (office_closed, stuck_claim) — never an address or message text',
  `alerted_at` datetime DEFAULT NULL COMMENT 'UTC: the alert for this row was raised — a stuck claim or a send that failed for good (once per row, so once per person per day)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups F3: the daily digest ledger — one row per person per office day the digest ran for them, and what it showed. Ids only, no text';

-- --------------------------------------------------------

--
-- Table structure for table `followup_events`
--

DROP TABLE IF EXISTS `followup_events`;
CREATE TABLE `followup_events` (
  `id` bigint unsigned NOT NULL,
  `item_id` int unsigned NOT NULL COMMENT 'followup_items.id (FK by convention)',
  `at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC: when it was written (the pool runs UTC)',
  `actor` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'system (the sweep and triage) | cta (a digest button, F3b — lib/internal_functions/followupDigest.js followup_digest_action; detail.for_user names the person the digest went to, and closed_by is set to them) | user:<users.user> (a person on the Follow-ups page, F4 — services/followupActionService.js, which also sets followup_items.closed_by on every close it makes). Only system is the machine: scripts/followupsF2Eval.js --retriage re-opens an item only when its LATEST event is actor system, so a person''s action is never undone — app-validated',
  `action` varchar(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1) | triaged | dismissed | no_reply_needed | triage_failed (F2 triage) | restored | done | snoozed | not_needed | reassigned | task_made (F4, a person on the Follow-ups page; restored is what F2 triage reads: a restored party is never auto-dropped again) | flagged (F4b: a person sent the item to a reviewer as a task; the item is unchanged) | expired (T5: the system closed a folded unknown caller after followup_unknown_expire_days days folded; actor system) — services/followupSweepService.js EVENT_ACTIONS, app-validated',
  `detail` json DEFAULT NULL COMMENT 'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}; triaged / dismissed / no_reply_needed: {verdict, hash, ai_call_id, kept, model, prompt_version}; triage_failed: {hash, code, why, prompt_version} (F2); done / not_needed: {from_state}; snoozed: {from_state, until}; reassigned: {from, to}; task_made: {from_state, task_id}; restored: {from_state, close_reason, merged_into}, and on the open item a restore folded into {restored_from} (F4); flagged: {task_id, to} (F4b; the note is in the task); any action with actor cta (F3b, a digest button: done / not_needed / snoozed) adds {for_user, digest_id, via: ''digest''}; expired: {days, kept, last_inbound_at, folded_at} (T5)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups: every state change of a followup_items row — the cross-check against yesterday. Comms metadata — lib/sqlGuard sensitive tier';

-- --------------------------------------------------------

--
-- Table structure for table `followup_items`
--

DROP TABLE IF EXISTS `followup_items`;
CREATE TABLE `followup_items` (
  `id` int unsigned NOT NULL,
  `party_key` varchar(300) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'who is waiting: contact:<contacts.contact_id> when an ACTIVE contact_phones / contact_emails row (end_date IS NULL) holds the identifier, else phone:<10 digits>, else email:<lowercased bare address>. The sweep re-keys an unknown identifier that became a contact (event rekeyed) or folds it into the contact''s open item (close_reason merged)',
  `contact_id` int unsigned DEFAULT NULL COMMENT 'contacts.contact_id (FK by convention) when party_key is contact:<id>; NULL = an unknown number or address',
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id (FK by convention): the best linked matter. NULL until F2 links it',
  `state` varchar(10) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'open' COMMENT 'open | snoozed | done | dismissed — app-validated (services/followupSweepService.js STATES)',
  `open_uniq` varchar(300) COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (if((`state` in (_utf8mb4'open',_utf8mb4'snoozed')),`party_key`,NULL)) VIRTUAL COMMENT 'GENERATED: party_key while open or snoozed, else NULL. UNIQUE uk_followup_open = at most ONE open item per party (the contact_phones.is_primary_uniq pattern): a racing second insert fails ER_DUP_ENTRY and the writer re-runs against the winner. Writers lock the open item with SELECT … WHERE open_uniq = ? FOR UPDATE',
  `opened_at` datetime NOT NULL COMMENT 'UTC: the first inbound''s time (mail LEAST(date, ingested_at), texts processed_at, calls raw_extra.started_at) — never log.log_date, which is firm-local naive',
  `last_inbound_at` datetime DEFAULT NULL COMMENT 'UTC: the latest inbound. An outbound later than this, sent outside YisraCase, closes the item replied',
  `last_outbound_at` datetime DEFAULT NULL COMMENT 'UTC: the latest outbound seen to the party while the item was open',
  `channels` set('email','sms','call','voicemail','web') COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'every channel the party used since the item opened; voicemail is marked from a transcript, never opens an item',
  `inbound_count` int unsigned NOT NULL DEFAULT '0' COMMENT 'inbound messages / calls since opened (a merge adds the loser''s)',
  `category` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'F2 triage: client | lead | counsel | court_trustee | staff | vendor | vendor_pitch | automated_notice | spam | personal | unknown (services/followupTriageService.js CATEGORIES — app-validated). NULL = not triaged',
  `needs_reply` tinyint(1) DEFAULT NULL COMMENT 'F2 triage; NULL = not triaged',
  `want` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'F2 triage: one line, what the person wants (comms content — the table is in the sqlGuard sensitive tier)',
  `suggested_action` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'F2 triage: one line',
  `priority` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'F2 triage + rules',
  `due_at` datetime DEFAULT NULL COMMENT 'UTC; F2 rules / F5 the promised response time',
  `owner_user_id` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention); F2 routing',
  `snooze_until` datetime DEFAULT NULL COMMENT 'UTC; set with state snoozed (F4). A new inbound re-opens a snoozed item and clears it',
  `closed_at` datetime DEFAULT NULL COMMENT 'UTC: when it closed (for replied, the reply''s own time)',
  `closed_by` tinyint DEFAULT NULL COMMENT 'users.user who closed it; NULL with closed_at set = the system',
  `close_reason` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'replied | manual | dismissed | no_reply_needed | merged | expired (T5: the system closed a folded unknown caller — no message, folded followup_unknown_expire_days days — with state dismissed, so it sits in the Dropped view and Restore works; services/followupExpiryService.js) — app-validated (CLOSE_REASONS)',
  `ack_sent_at` datetime DEFAULT NULL COMMENT 'UTC; F5 acknowledgement bookkeeping',
  `ack_channel` varchar(10) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'F5: email | sms',
  `source_refs` json DEFAULT NULL COMMENT 'the newest 10 sources: [{t: table, id, at: ISO UTC}], newest first',
  `ai_call_id` int DEFAULT NULL COMMENT 'ai_calls.id of the latest triage (F2)',
  `triaged_at` datetime DEFAULT NULL COMMENT 'UTC (F2)',
  `triage_hash` char(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'F2: hash of the triage inputs; re-triage only when it changes',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups (ref/FOLLOWUPS_DESIGN.md §4): one row per party waiting on the firm, kept by services/followupSweepService.js. Comms content — lib/sqlGuard sensitive tier';

-- --------------------------------------------------------

--
-- Table structure for table `form_submissions`
--

DROP TABLE IF EXISTS `form_submissions`;
CREATE TABLE `form_submissions` (
  `id` bigint unsigned NOT NULL,
  `form_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `link_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `link_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('draft','submitted') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'draft',
  `version` int unsigned NOT NULL DEFAULT '0',
  `schema_version` int unsigned NOT NULL DEFAULT '1',
  `data` json NOT NULL,
  `submitted_by` int unsigned DEFAULT NULL,
  `linked_by` int unsigned DEFAULT NULL,
  `linked_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'DATETIME(3) since 2026-11-11: POST /api/forms/draft expected_updated_at compares it to the millisecond (at whole seconds two saves in one second were indistinguishable)',
  `draft_key` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS ((case when (`status` = _utf8mb4'draft') then concat(`form_key`,_utf8mb4':',`link_type`,_utf8mb4':',`link_id`) else NULL end)) STORED
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `form_template_versions`
--

DROP TABLE IF EXISTS `form_template_versions`;
CREATE TABLE `form_template_versions` (
  `id` int unsigned NOT NULL,
  `template_id` int unsigned NOT NULL,
  `schema_version` int unsigned NOT NULL,
  `definition` json NOT NULL,
  `published_by` int unsigned DEFAULT NULL,
  `published_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `form_templates`
--

DROP TABLE IF EXISTS `form_templates`;
CREATE TABLE `form_templates` (
  `id` int unsigned NOT NULL,
  `form_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `title` varchar(150) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `link_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `schema_version` int unsigned NOT NULL DEFAULT '1',
  `definition` json DEFAULT NULL,
  `draft_definition` json NOT NULL,
  `published_at` datetime DEFAULT NULL,
  `updated_by` int unsigned DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `visibility` enum('internal','portal','public') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'internal'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `hook_delivery_logs`
--

DROP TABLE IF EXISTS `hook_delivery_logs`;
CREATE TABLE `hook_delivery_logs` (
  `id` bigint NOT NULL,
  `execution_id` bigint NOT NULL,
  `target_id` int NOT NULL,
  `request_url` varchar(2048) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `request_method` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `request_body` json DEFAULT NULL,
  `response_status` int DEFAULT NULL,
  `response_body` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `status` enum('success','failed','queued','captured') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'failed',
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `attempts` int NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `hook_executions`
--

DROP TABLE IF EXISTS `hook_executions`;
CREATE TABLE `hook_executions` (
  `id` bigint NOT NULL,
  `hook_id` int NOT NULL,
  `slug` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `raw_input` json DEFAULT NULL,
  `filter_passed` tinyint(1) DEFAULT NULL,
  `transform_output` json DEFAULT NULL,
  `status` enum('received','filtered','processing','delivered','partial','failed','captured') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'received' COMMENT 'received = queued for the drain (claimed_at NULL) or running filter and transform (claimed_at set, completed_at NULL); processing = transform written, targets running; filtered | delivered | partial | failed | captured = final. A row stuck in processing after its claim must NOT be re-run automatically — targets may have fired. (Async receiver, 2026-10-28)',
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `claimed_at` datetime(3) DEFAULT NULL COMMENT 'Async receiver (2026-10-28): when a drain — the Cloud Tasks doorbell POST /process-hook-execution/:id or the /process-jobs cron — claimed this row to run filter, transform and targets. NULL = still queued (status received), or a row that predates the async receiver. The claim is ONE conditional UPDATE (WHERE status = received AND claimed_at IS NULL): Cloud Tasks delivers at least once and the loser of the claim does nothing. A synchronous run (dry run, live-test, /internal/hook-replay, the kill-switch path) sets claimed_at at INSERT so the drain never picks it up.',
  `completed_at` datetime(3) DEFAULT NULL COMMENT 'Async receiver: when the drain finished and status became final. completed_at - created_at is the end-to-end pipeline time (created_at is receipt). NULL while queued or running, and on rows that predate the async receiver.',
  `attempts` tinyint unsigned NOT NULL DEFAULT '0' COMMENT 'Async receiver: claims so far, bumped AT claim time (a run that killed its instance has already spent its attempt). The stale sweep (lib/hookDrain.js) re-queues or fails a claimed row that never completed; its window and cap live there.',
  `dedup_key` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'Async hook receiver S3 (2026-10-27): the provider event id resolved from hooks.dedup_path at receipt (longer than 191 chars: sha256 hex). UNIQUE with hook_id — a redelivered event fails its INSERT and is answered 200 with no row. NULL when the hook has no path, the event no value, or the row was written by a synchronous run (live-test, replay, kill-switch path) — NULLs never collide.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `hook_targets`
--

DROP TABLE IF EXISTS `hook_targets`;
CREATE TABLE `hook_targets` (
  `id` int NOT NULL,
  `hook_id` int NOT NULL,
  `target_type` enum('http','workflow','sequence','internal_function') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'http',
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `position` int NOT NULL DEFAULT '0',
  `method` enum('GET','POST','PUT','PATCH','DELETE') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'POST',
  `url` varchar(2048) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `headers` json DEFAULT NULL,
  `credential_id` int DEFAULT NULL,
  `body_mode` enum('transform_output','template') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'transform_output',
  `body_template` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `config` json DEFAULT NULL,
  `conditions` json DEFAULT NULL,
  `transform_mode` enum('passthrough','mapper','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'passthrough',
  `transform_config` json DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `hooks`
--

DROP TABLE IF EXISTS `hooks`;
CREATE TABLE `hooks` (
  `id` int NOT NULL,
  `slug` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `auth_type` enum('none','api_key','hmac') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'none',
  `auth_config` json DEFAULT NULL,
  `filter_mode` enum('none','conditions','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'none',
  `filter_config` json DEFAULT NULL,
  `transform_mode` enum('passthrough','mapper','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'passthrough',
  `transform_config` json DEFAULT NULL,
  `dedup_path` varchar(100) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Async hook receiver S3 (2026-10-27): dot-path into the received event ({body,headers,query,method,meta}) of the PROVIDER event id — RingCentral body.uuid, Quo body.id. The receiver stores the resolved value as hook_executions.dedup_key; a second event with the same id for this hook is answered 200 and NOT recorded (no row, nothing runs). NULL = no dedup. Edited in the hook editor (Filter tab).',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `version` int NOT NULL DEFAULT '1',
  `last_modified_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `capture_mode` enum('off','capturing') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'off',
  `captured_sample` json DEFAULT NULL,
  `captured_at` datetime DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `host_routes`
--

DROP TABLE IF EXISTS `host_routes`;
CREATE TABLE `host_routes` (
  `id` int unsigned NOT NULL,
  `host` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'an active public host (`hosts`), lower-case, no scheme or port; never the app host',
  `path` varchar(255) COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'empty string = the host root; else /a or /a/b: lower-case [a-z0-9-] segments, no trailing slash, first segment never one character (reserved). Empty, not NULL, so UNIQUE(host, path) holds for the root too',
  `kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'page | booking | form | redirect (app-validated): what the address serves',
  `target` varchar(100) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the natural key of what is served: pages.slug, booking_views.slug, form_templates.form_key or redirects.slug, by kind. Not an id and not an FK: renaming the target leaves the address dead until it is re-pointed',
  `mode` varchar(20) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'serve' COMMENT 'serve = answer at this address; redirect = 302 to the same thing on the primary public host (/p/, /b/, /f/ or /r/ + target). App-validated',
  `src_tag` varchar(30) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'kind booking only: the attribution tag used when the visitor''s URL carries no ?src= (lib/bookingSrc.js shape); NULL = none',
  `is_site` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'kind page only: 1 = this page is the real content of this host and may be indexed. 0 = a page served on a host other than the primary public host carries X-Robots-Tag noindex (look-alike pages across domains)',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = kept but not served: the address behaves as if the row were absent',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `created_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  `updated_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Addresses: host + path on a public host bound to a page, booking view, form or short link (services/hostRouteService.js; served by routes/pageLanding.js before any canonical-host redirect). The platform allowlist (/p /b /m ...) always wins over a row here.';

-- --------------------------------------------------------

--
-- Table structure for table `hosts`
--

DROP TABLE IF EXISTS `hosts`;
CREATE TABLE `hosts` (
  `id` int unsigned NOT NULL,
  `hostname` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'lower-case host name, no scheme, port or path; unique',
  `role` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public' COMMENT 'public | app | portal (app-validated). public = a host the firm''s client-facing surface is served on (the landing origin); app = a host of the staff app; portal = a host of the client portal: it serves only /portal and /api/portal (routes/pageLanding.js), and brand_id says whose portal it is (NULL = the firm''s). All three are read (lib/publicHosts.js) and kept apart: a portal host is never a public host or an app host, and no link is minted on it. A row with any other role is ignored',
  `is_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = the primary of its group: the firm''s hosts (brand_id NULL) or one brand''s. Links are minted on it (lib/firmConfig publicUrl / publicUrlFor) and its group''s redirects go to it. One active public row per group should carry it (app-validated); if several or none do, the first by is_primary DESC, id leads and the reader logs it',
  `redirect_to_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = GET and HEAD on this host answer 302 to the same URL on the primary host of its group (routes/pageLanding.js); POST is answered in place. 0 = the host serves in place. Ignored on a primary itself',
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this host belongs to; NULL = the firm. Groups the hosts (lib/publicHosts.js): a brand''s links are minted on its own primary. Read by the host row''s status only: a retired brand''s host keeps resolving. No FK: brands are deactivated, never deleted',
  `status` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active' COMMENT 'active | pending | off (app-validated). pending = inserted for a client hostname that Cloudflare has not finished validating (scripts/frontDoor.js hostname add); read by nothing but that script, and not a host of the app: lib/publicHosts.js loads active rows only. off = kept but not a host of the firm: requests on it are treated as on any unknown host',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `cf_custom_hostname_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Cloudflare''s id of this host''s custom hostname on the platform zone (Cloudflare for SaaS: a client''s own hostname, attached by scripts/frontDoor.js hostname add). NULL = not attached that way. Written and read by that script only: the app does not read it',
  `cf_adopted_at` datetime DEFAULT NULL COMMENT 'UTC. Set when an ACTIVE row — a public host the app already served, or a portal row — was attached as a custom hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The host names the firm answers on (lib/publicHosts.js is the one reader). Which hosts are public is a security boundary: authored page HTML serves only on a public host, never on the app host that holds the staff login. Rows are written by scripts/frontDoor.js (its host and hostname stages), which writes the name''s row in the tenant registry in the same transaction; a row changed in the SU db console does not reach the registry (the script''s check stage shows the difference). The app picks a change up within 60 s.';

-- --------------------------------------------------------

--
-- Table structure for table `image_library`
--

DROP TABLE IF EXISTS `image_library`;
CREATE TABLE `image_library` (
  `id` int unsigned NOT NULL,
  `url` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `filename` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `original_name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `title` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `tags` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `collection` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `mime` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `size` bigint unsigned DEFAULT NULL,
  `width` smallint unsigned DEFAULT NULL,
  `height` smallint unsigned DEFAULT NULL,
  `visibility` enum('public','private') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public',
  `uploaded_by` tinyint unsigned DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `deleted_at` datetime DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `inbox_views`
--

DROP TABLE IF EXISTS `inbox_views`;
CREATE TABLE `inbox_views` (
  `id` int unsigned NOT NULL,
  `user` tinyint NOT NULL COMMENT 'users.user (FK by convention)',
  `name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `mailbox_ids` json DEFAULT NULL COMMENT '[mailboxes.id, ...]; NULL or [] = all boxes the viewer can read. A view never grants access: every id must be readable at write time and is re-checked / intersected against channel_grants at every read (S2)',
  `filters` json DEFAULT NULL COMMENT 'Saved-view filter vocabulary = services/mailbox/mailReadService.js FILTER_KEYS (S2, grown since: unread_only/has_case/no_case/client_only/has_files/all_folders/sent_only booleans + from_domain + q). Unknown keys are REFUSED on write and ignored on read; the stored shape keeps only narrowing entries',
  `is_default` tinyint(1) NOT NULL DEFAULT '0',
  `sort_order` int NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Per-user saved mixed-inbox views (S2). Created in S0, read by nothing until S2';

-- --------------------------------------------------------

--
-- Table structure for table `issue_reports`
--

DROP TABLE IF EXISTS `issue_reports`;
CREATE TABLE `issue_reports` (
  `id` bigint NOT NULL,
  `user_id` int DEFAULT NULL,
  `user_name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `kind` enum('problem','idea','question','casey','from_casey') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'problem' COMMENT 'What the reporter filed: problem / idea / question from the Help & Support button; `casey` (Casey v2 S4b) from the flag on a Casey answer or Casey''s own flag_for_review tool; `from_casey` (Casey v2 S7) a message Casey itself sent the firm''s IT through its message_it tool — not shown in the user''s chat (the pane hides the step outside review), and it has no reply outcomes (the answer is a Casey Note or a code change). Both Casey kinds carry context.casey {chat_id, seq, model, prompt_version, by} naming the chat, which a superuser reads in Admin → Casey Chats.',
  `note` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `page_url` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `context` json DEFAULT NULL,
  `emailed_at` datetime DEFAULT NULL,
  `email_error` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `resolved_at` datetime DEFAULT NULL,
  `resolved_by` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `resolution` varchar(24) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'outcome key of the last reply that went out to the reporter (services/issueReportService.js OUTCOMES — app-validated per kind); NULL = never replied (a silent resolve leaves it NULL)',
  `reply_message` text COLLATE utf8mb4_general_ci COMMENT 'the personal note in the last reply that went out, plain text (escaped into the email); NULL = generic text only',
  `replied_at` datetime DEFAULT NULL COMMENT 'UTC — when the last reply to the reporter went out; written only after the send succeeds',
  `reply_error` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'why the last reply ATTEMPT failed; NULL once a reply goes out. A failure writes only this — an earlier reply record (resolution / replied_at) stands',
  `reply_claimed_at` datetime DEFAULT NULL COMMENT 'UTC — set while a reply send is in flight (respond() claim), NULL otherwise; blocks a second send; older than 15 min = abandoned and may be taken over',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `job_results`
--

DROP TABLE IF EXISTS `job_results`;
CREATE TABLE `job_results` (
  `id` bigint NOT NULL,
  `job_id` bigint NOT NULL,
  `attempt` int NOT NULL,
  `status` enum('success','failed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `output_data` json DEFAULT NULL,
  `error_message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `duration_ms` int DEFAULT '0',
  `executed_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `execution_number` int NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `jwt_api_audit_log`
--

DROP TABLE IF EXISTS `jwt_api_audit_log`;
CREATE TABLE `jwt_api_audit_log` (
  `id` bigint NOT NULL,
  `route` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `method` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `headers` json DEFAULT NULL,
  `query_params` json DEFAULT NULL,
  `body` json DEFAULT NULL,
  `ip_address` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `auth_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `username` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `auth_status` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `key_renewal_requests`
--

DROP TABLE IF EXISTS `key_renewal_requests`;
CREATE TABLE `key_renewal_requests` (
  `id` int NOT NULL COMMENT 'Request id; the email link names it (?open=tabPanel~adminReadonlyKeys~renew-<id>).',
  `key_id` int NOT NULL COMMENT 'The session key (readonly_api_keys.id) asking to be renewed. Always a ROOT key: a child is renewed by its manager key, never through a request.',
  `reason` varchar(200) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'Why the session needs the key back, in its own words. Plain text, 10-200 chars, validated in routes/api.keyRenewalRequests.js; shown escaped in the email and the pane.',
  `requested_ttl_min` int DEFAULT NULL COMMENT 'TTL the session asked for, in minutes (checked against the renew caps at request time); NULL = the key kind''s default.',
  `notify_user` int NOT NULL COMMENT 'users.user emailed: the key''s created_by at request time.',
  `key_expires_at` datetime NOT NULL COMMENT 'Snapshot of readonly_api_keys.expires_at when the request was made (UTC). A live key may ask ahead of its expiry.',
  `status` varchar(16) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'pending' COMMENT 'pending | approved | denied. App-validated. One pending row per key (uk_krr_pending).',
  `requested_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC (the pool runs UTC).',
  `request_ip` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `email_error` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Why the notification email failed; NULL = sent (the SMTP relay took it). A failed send leaves the request pending and listed in the pane.',
  `decided_by` int DEFAULT NULL COMMENT 'users.user of the SU who approved or denied.',
  `decided_at` datetime DEFAULT NULL COMMENT 'UTC.',
  `granted_ttl_min` int DEFAULT NULL COMMENT 'Approved: the TTL the SU granted, in minutes.',
  `new_expires_at` datetime DEFAULT NULL COMMENT 'Approved: the key''s new expires_at (UTC), as the renew wrote it.',
  `pending_key` int GENERATED ALWAYS AS (if((`status` = _utf8mb4'pending'),`key_id`,NULL)) STORED COMMENT 'key_id while pending, else NULL: the UNIQUE uk_krr_pending makes one pending request per key, across instances.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Session-key renewal requests (key-renew-req, 2026-11-19): an expired (or expiring) ycro_ key asks its creator to renew it; the SU approves in the Session Keys pane, which runs the ordinary renew. The key secret never changes.';

-- --------------------------------------------------------

--
-- Table structure for table `legacy_route_log`
--

DROP TABLE IF EXISTS `legacy_route_log`;
CREATE TABLE `legacy_route_log` (
  `id` bigint NOT NULL,
  `ts` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `route` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `method` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `ip` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `query_json` json DEFAULT NULL,
  `body_json` json DEFAULT NULL,
  `headers_json` json DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `log`
--

DROP TABLE IF EXISTS `log`;
CREATE TABLE `log` (
  `log_id` int NOT NULL,
  `log_type` enum('email','sms','call','other','form','status','note','court email','docs','appt','update','task','event','esign') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `log_date` datetime NOT NULL COMMENT 'Firm-local wall clock written under THREE spellings that are today the same offset (found 2026-09-25): logService.createLogEntry CONVERT_TZ(..., EST5EDT), the after_contact_update DB trigger CONVERT_TZ(..., America/New_York), and the firm zone America/Detroit (FIRM_TIMEZONE env). A future zone change touches all three literals, in two languages. CONVERT_TZ with named zones returns NULL on a MySQL without tz tables loaded and this column is NOT NULL — a real-engine clone needs mysql_tzinfo_to_sql first',
  `log_link` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `log_link_type` enum('contact','case','appt','bill','phone','email','task','event') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_link_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_about_type` enum('contact','case','appt','bill','phone','email','task','event') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_about_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_by` tinyint unsigned NOT NULL,
  `log_data` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `log_extra` json DEFAULT NULL,
  `log_from` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_to` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_subject` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_message` varchar(10000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `log_form_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_form_sub` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `log_direction` enum('incoming','outgoing') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='text, includes email body, sms message, note, etc';

-- --------------------------------------------------------

--
-- Table structure for table `mail_attachment_filings`
--

DROP TABLE IF EXISTS `mail_attachment_filings`;
CREATE TABLE `mail_attachment_filings` (
  `id` bigint unsigned NOT NULL,
  `mail_message_id` bigint unsigned NOT NULL COMMENT 'mail_messages.id (no FK on purpose: the filing record outlives a purged or pruned mail copy)',
  `part` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'IMAP body part id, as mail_messages.attachments[].part (e.g. 2, 1.2)',
  `status` varchar(12) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'filing' COMMENT 'filing = claimed, upload in flight (a claim older than 15 min is stale and may be re-claimed); filed = in Dropbox. App-validated (sql_mode is not strict)',
  `claimed_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC. When the current claim was taken; the stale-claim clock',
  `filename` varchar(255) COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'name as the mail carried it (before sanitizing); the filed name is the last segment of dropbox_path',
  `size` bigint unsigned DEFAULT NULL COMMENT 'bytes actually filed (decoded); NULL while filing',
  `link_type` varchar(12) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'case | contact | NULL (unknown sender, unsorted) — what the file was registered to',
  `link_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id or contacts.contact_id per link_type',
  `placement` varchar(12) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'case = under the case folder; unsorted = in the unsorted client-uploads bin',
  `match_method` varchar(40) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'how the case was chosen: case_id_in_subject | case_id_in_body | sender_open_case | sender_retained_case | explicit | refiled | none (emailCaseMatchService)',
  `dropbox_path` text COLLATE utf8mb4_general_ci COMMENT 'path_display Dropbox returned (post-autorename truth); may go stale when staff move the file — dropbox_id does not',
  `dropbox_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'utf8mb4_bin ON PURPOSE — Dropbox ids are case-sensitive (id:...). The refile handle; never normalize this collation',
  `document_id` bigint unsigned DEFAULT NULL COMMENT 'documents.id from write-time registration; NULL when registration failed (the sync picks the file up later)',
  `filed_by` int DEFAULT NULL COMMENT 'users.user who caused it; NULL = automation',
  `filed_at` datetime DEFAULT NULL COMMENT 'UTC. When the upload landed',
  `refiled_at` datetime DEFAULT NULL COMMENT 'UTC. Last email_attachments_refile move'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Email attachments filed to Dropbox (ref/EMAIL_ATTACHMENTS_DESIGN.md): the per-part idempotency claim, the audit of where each went, and the refile handle';

-- --------------------------------------------------------

--
-- Table structure for table `mail_attachment_notices`
--

DROP TABLE IF EXISTS `mail_attachment_notices`;
CREATE TABLE `mail_attachment_notices` (
  `digest_key` varchar(40) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'which digest: the workflow step''s digest_key (docs@ intake: docs@). A burst never spans two keys',
  `mail_message_id` bigint unsigned NOT NULL COMMENT 'mail_messages.id (no FK on purpose: outlives a purged or pruned mail copy)',
  `sender` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the From address, lowercased — the burst key; #<mail_message_id> when the email had none (never grouped)',
  `ingested_at` datetime NOT NULL COMMENT 'UTC. mail_messages.ingested_at — the burst clock (quiet time and cap are measured on it)',
  `result` mediumtext COLLATE utf8mb4_general_ci COMMENT 'JSON: the email_attachments_file result the notice is built from. NULL while the email''s files are being filed (a placeholder: holds the digest back for 15 minutes at most)',
  `digest_of` bigint unsigned DEFAULT NULL COMMENT 'the mail_message_id whose workflow sent the notice covering this email; rows sharing it are one burst. NULL = not notified yet',
  `notified_at` datetime DEFAULT NULL COMMENT 'UTC. When the row was claimed into a notice',
  `created_at` datetime NOT NULL COMMENT 'UTC. When the filing step queued it (the placeholder''s staleness clock)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Email attachments burst digest (ref/EMAIL_ATTACHMENTS_DESIGN.md §8): one row per email whose notice waits for its sender''s burst to end';

-- --------------------------------------------------------

--
-- Table structure for table `mail_image_senders`
--

DROP TABLE IF EXISTS `mail_image_senders`;
CREATE TABLE `mail_image_senders` (
  `id` int unsigned NOT NULL,
  `user` tinyint NOT NULL COMMENT 'users.user (FK by convention) - whose trust this is; every query carries user = caller',
  `address` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'sender address as the hub parses From (the <angle> part), lowercased at write; app-validated',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Comms hub: per-user "always show images from" senders (S2). Remote images are blocked by default (read receipts); a row here makes this user''s view of mail From this address load them. Never a grant, never firm-wide.';

-- --------------------------------------------------------

--
-- Table structure for table `mail_messages`
--

DROP TABLE IF EXISTS `mail_messages`;
CREATE TABLE `mail_messages` (
  `id` bigint unsigned NOT NULL,
  `mailbox_id` int unsigned NOT NULL COMMENT 'mailboxes.id (FK by convention)',
  `folder` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `uid` int unsigned DEFAULT NULL COMMENT 'IMAP UID within (mailbox, folder, UIDVALIDITY). NULLABLE on purpose: UIDVALIDITY re-key parks rows at NULL, then sets finals (§4.1) - UNIQUE allows many NULLs. Never make NOT NULL',
  `message_id` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Message-ID header (brackets stripped). Secondary dedupe + re-key match key for rows WITHOUT provider_id; the emit key under the default emission (mailbox-imap)',
  `provider_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'provider-native message id: Gmail = lowercase hex X-GM-MSGID (the id Gmail web/API/Apps Script use, = gmail-firm email_log.message_id); NULL for hosts without one. Identity for secondary dedupe + re-key where present; the emit key when mailboxes.emit_id_kind = provider (S1-G)',
  `gmail_labels` json DEFAULT NULL COMMENT 'Gmail labels at ingest (S2-L): the X-GM-LABELS list fetched with the message - system labels keep their leading backslash (Inbox, Sent, Important...), user labels as named; [] = none (archived). NULL = not Gmail (no X-GM-EXT-1) or stored before S2-L. A SNAPSHOT: archiving/relabelling in Gmail later is not seen until POST /api/mailboxes/:id/labels/snapshot re-fetches it (sync is S4). Never read by ingest or emission; the hub reads it through in_inbox',
  `in_inbox` tinyint unsigned GENERATED ALWAYS AS (((`folder` = _utf8mb4'INBOX') or (0 <> coalesce(concat(convert(char(92) using utf8mb4),_utf8mb4'Inbox') member of (`gmail_labels`),0)))) VIRTUAL NOT NULL COMMENT 'GENERATED (S2-L): 1 = in the Inbox for the comms hub - folder INBOX, OR the gmail_labels snapshot holds the Inbox system label (backslash + Inbox; CHAR(92) keeps the DDL free of escapes). The ONE definition of Inbox for the hub list, unread and view counts and mark-all (services/mailbox/mailReadService.js); indexed with mailbox_id + date',
  `in_reply_to` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `thread_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'thread root, written by the worker: the first References id, else In-Reply-To, else the message''s own Message-ID (brackets stripped) - the whole rule (OQ1, answered in S2: no subject/participants fallback). The hub groups a thread by it across every readable mailbox',
  `from_addr` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'first From: address in display form - Name <a@b> (name quoted when it has specials) or bare a@b; emails lowercased',
  `to_addrs` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'To: list, comma-separated display forms (see from_addr); NULL when empty',
  `cc_addrs` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'Cc: list, comma-separated display forms (see from_addr); NULL when empty',
  `subject` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `date` datetime DEFAULT NULL COMMENT 'Date header, stored UTC (DB pool runs UTC); IMAP INTERNALDATE when the header is missing or outside 1970-2100',
  `snippet` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `body_text` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'inline per D1',
  `body_html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'inline per D1; untrusted mail HTML - sanitize/sandbox at render (S2)',
  `attachments` json DEFAULT NULL COMMENT '[{part, filename, size, mime, cid?}] - STRUCTURE ONLY, no bytes (D1); every non-body leaf incl. inline images (cid) and attached messages; size = the server''s ENCODED size. Parts stream on demand via GET /api/mailboxes/:id/messages/:mid/parts/:part, grant-checked',
  `raw_ref` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'reserved for the GCS archival slice (S6): raw .eml pointer. NULL in v1',
  `gcs_ref` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'reserved for the GCS archival slice (S6): attachments pointer. NULL in v1',
  `size` int unsigned DEFAULT NULL,
  `flags` set('seen','answered','flagged','draft') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'SERVER flags (mailbox-level), mirrored read-mostly. YisraCase''s own read state, shared by everyone who can see the message, lives in mail_read_state, NOT here; v1 never writes \\Seen back (§4.3)',
  `log_id` int DEFAULT NULL COMMENT 'log.log_id bridge to the curated log tier / case linking (FK by convention); NULL = not emitted or not logged',
  `ingested_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the S1 worker stored the row (UTC). The OQ2 2-year pruning axis: `date` is the sender-supplied header and can be absent or lie'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Tier-1 mailbox store (D1): every message in every ingested folder, grant-controlled. 2-year full-body mirror window (OQ2); the provider + future GCS archive are the long-term record; pruning lands by S4';

-- --------------------------------------------------------

--
-- Table structure for table `mail_read_state`
--

DROP TABLE IF EXISTS `mail_read_state`;
CREATE TABLE `mail_read_state` (
  `user` tinyint NOT NULL COMMENT '-1 = the SHARED row, which alone decides read / unread; else users.user (FK by convention) = who marked it read. A query that decides unread binds -1, never the caller',
  `message_fk` bigint unsigned NOT NULL COMMENT 'mail_messages.id (FK by convention); delete with the message on prune / orphan purge',
  `read_at` datetime NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Read state, SHARED (§4.3, Fred 2026-12-30): the row with user = -1 present = the message is read, for everyone who can see it; absent = unread. A row with a real user = that person marked it read (opening it while unread does), read_at = the last time they did: history for the reader''s "Read by" line, it decides nothing. Writer: services/mailbox/mailReadService.js; the -1 is SHARED_READER in lib/mailReadState.js';

-- --------------------------------------------------------

--
-- Table structure for table `mail_sends`
--

DROP TABLE IF EXISTS `mail_sends`;
CREATE TABLE `mail_sends` (
  `id` int unsigned NOT NULL,
  `mailbox_id` int unsigned NOT NULL COMMENT 'mailboxes.id (FK by convention) - the box sent AS (an alias box keeps its own id; the copy lands in the parent)',
  `user` tinyint NOT NULL COMMENT 'users.user (FK by convention) - who clicked Send; the hub is interactive-only, never 0/automation',
  `message_id` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'RFC Message-ID, brackets stripped as in mail_messages.message_id; NULL for a Gmail send (Gmail rewrites it - provider_id is the key there)',
  `provider_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Gmail hex id (lowercase X-GM-MSGID), as mail_messages.provider_id; NULL for SMTP sends',
  `email_log_id` int DEFAULT NULL COMMENT 'email_log.id of the adapter''s outbound-* row (best-effort lookup; NULL if the fire-and-forget row was not found)',
  `case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id the sender asked to link the sent copy to (composer Case field); NULL = none asked',
  `case_link_state` varchar(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'app-validated: NULL (no case asked) | pending (mail_sent_case_link job will link the stored copy) | linked (case_log_id set) | failed (job gave up; error alert raised)',
  `case_log_id` int DEFAULT NULL COMMENT 'log.log_id the sent copy was linked to (via mailReadService.caseLink, or created at send when no copy will ever be stored)',
  `sent_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC (the pool runs UTC) - when the dispatch succeeded'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='S2P: one row per comms-hub send - attribution (Sent by X via YisraCase, design OQ4) + the Case field''s link state. Written post-dispatch, best-effort (a failed insert never fails the send); read by thread/message responses (sent_by).';

-- --------------------------------------------------------

--
-- Table structure for table `mailboxes`
--

DROP TABLE IF EXISTS `mailboxes`;
CREATE TABLE `mailboxes` (
  `id` int unsigned NOT NULL,
  `address` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'mailbox email address, lowercased at write; unique (general_ci = case-insensitive)',
  `domain` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'derived from address at write (part after @) by mailboxService; never client-supplied',
  `display_name` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `color` varchar(7) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'comms hub colour (S2): #rrggbb lowercase, app-validated; NULL = none chosen (neutral). Set at create (pick, else a random unused public/js/mailboxColor.js PALETTE entry) and editable by SU or the box''s can_manage holders. Cosmetic only - drawn as given where it clears 3:1 on the theme, else a lighter/darker shade of the same hue',
  `imap_host` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'row data, never a code constant (D2); changing host/port requires re-entering imap_secret in the same write (credential-redirect guard)',
  `imap_port` int NOT NULL DEFAULT '993',
  `imap_user` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `imap_secret` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'ENCv1 ciphertext via lib/credentialCrypto (same pattern as email_credentials.smtp_pass); identity creds or mailbox password per D3 - transport-agnostic. WRITE-ONLY: no API response carries it in any shape (has_secret boolean instead). NULL = not set',
  `send_credential_id` int unsigned DEFAULT NULL COMMENT 'email_credentials.id (FK by convention); NULL = read-only mailbox. Grant checks for sending live on interactive routes only, never in emailService (D6)',
  `alias_of` int unsigned DEFAULT NULL COMMENT 'S3-R: parent mailboxes.id (FK by convention). NOT NULL = this row is a send-as ALIAS of that box - the ONE definition of SEND-ONLY (mailReadService.SEND_ONLY_SQL). An alias never polls (ingest stays off, no secret; host/login copied from the parent) and a can_read grant on it reads the alias SLICE of the parent: rows labelled alias_label or carrying the address in From/To/Cc; within it From = the alias is Sent, the rest Inbox. SU may re-point it to another real box (PATCH; host/login re-copied) - never cleared, never set on a full box, never an alias of an alias',
  `alias_label` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'S3-R: the Gmail label whose filter files this ALIAS box''s mail in the parent (exact spelling, case-sensitive in JSON MEMBER OF - live: IT / Rena / Shoshana). Catches Bcc and list mail the From/To/Cc half of the slice misses. NULL = address matching only. A USER label: a system label (backslash-led, e.g. Inbox) is refused. Meaningful on alias rows (alias_of) only; SU-editable',
  `ingest_enabled` tinyint(1) NOT NULL DEFAULT '1',
  `ingest_folders` json DEFAULT NULL COMMENT 'per-folder CONFIG: {"<folder>": {"emit_to_rules": bool, "backfill"?: false}} - which folders the worker polls, which emit into the rules pipeline (§4.1), and (S1-G) backfill:false = store only mail arriving after first sight (no history; decided at first sight; a later re-key stores only above the highest re-mapped UID). Everything polled is stored to mail_messages regardless - except drafts, never stored nor emitted (DRAFT GUARD, §4.1: the IMAP Draft flag OR the Gmail Draft label - Gmail does not flag drafts in All Mail; label patch 2026-10-11). mailboxService always writes it (backfill only when false); v1 default {"INBOX":{"emit_to_rules":true}} (Sent is opt-in, emit_to_rules false - host Sent names vary). Gmail: [Gmail]/All Mail as the ONLY folder (one copy of inbound, sent and labelled mail; sent mail emits too) - never All Mail alongside other folders (every labelled message stored twice)',
  `ingest_state` json DEFAULT NULL COMMENT 'per-folder CURSOR, written only by services/mailbox/mailboxIngestService.js (its header is the contract): {"<folder>": {uidvalidity, last_uid = new-mail cursor, backfill_uid = backlog still to store below it (absent = done), backfill_floor_uid = re-keyed backfill:false folder stores only above it, backfill_emit_after = ISO emit horizon from a re-key (null = store-only), backfill_skipped_below / _at = backfill:false baseline, checked_at, errors, backfill_errors, last_error, last_error_at, rekeyed_at, backfill_done_at, no_provider_id_total / last_no_provider_id_at / _uid = stored, not emitted, drafts_skipped_total = Drafts never stored, poison = {uid, attempts, ..., held?} UID the new pass keeps failing on, quarantined = [...] last 20 UIDs skipped for good, quarantined_total (POISON MESSAGES)}}. First poll baselines at UIDNEXT: existing mail stored (or skipped), never emitted. UIDVALIDITY change = re-key, never blanket purge. A folder dropped from ingest_folders keeps its key. NULL = never ingested',
  `emit_source_name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'emission override (S1-G): email_ingest_sources.name the worker emits this mailbox under. NULL (with emit_id_kind NULL) = mailbox-imap. SU PATCH only, set as a pair, must be an ACTIVE source row; decides the email_log dedupe space — see services/mailbox/mailboxIngestService.js EMISSION IDENTITY',
  `emit_id_kind` varchar(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'emission override (S1-G): rfc | provider (app-validated). The (source, message_id) key: rfc = RFC Message-ID, provider = mail_messages.provider_id. A provider mailbox NEVER falls back to the RFC id - a message without provider_id is stored, counted, alerted, never emitted. provider never under mailbox-imap; one provider mailbox per source',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT 'no hard delete - mail_messages rows reference mailboxes forever; 0 = deactivated',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='YC-native mailboxes (ref/MAILBOX_SYSTEM_DESIGN.md). Provider-blind connection rows; access via channel_grants(channel_type=mailbox)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_auth_requests`
--

DROP TABLE IF EXISTS `mcp_auth_requests`;
CREATE TABLE `mcp_auth_requests` (
  `id` int NOT NULL,
  `request_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the 22-char request id the browser carries to the consent pane; the id itself is never stored',
  `mcp_client_id` int NOT NULL,
  `redirect_uri` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the exact return address presented and verified; the code goes here and nowhere else. Over 500 chars is refused, never stored cut',
  `code_challenge` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'PKCE S256 challenge: exactly 43 base64url chars, anything else is refused. The only method accepted',
  `resource` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the resource the client asked a token for, e.g. https://app.4lsg.com/mcp — compared exactly (utf8mb4_bin); longer is refused',
  `scope` varchar(255) COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'what the client ASKED for, space-separated; longer is refused. The ticks on the consent pane decide what is granted, not this',
  `state` varchar(2048) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'the client''s opaque state, returned unchanged with the code. Over 2048 chars is refused: a cut state breaks the client''s own forgery check',
  `host` varchar(255) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the app host the request arrived on',
  `request_ip` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` datetime NOT NULL COMMENT 'created_at + 10 minutes (UTC)',
  `used_at` datetime DEFAULT NULL COMMENT 'set once, by the consent that spends it — approve or decline. Single use: a second consent on a used row is refused',
  `outcome` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'approved | declined; NULL while pending or expired unused',
  `user_id` tinyint DEFAULT NULL COMMENT 'users.user of the staff member who answered the consent pane'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='MCP OAuth: /oauth/authorize requests awaiting consent in the shell (§7.2). An APPROVED row is kept while its grant exists (mcp_grants.auth_request_id points here); only unanswered and declined rows may be swept. Denied to every session key (lib/sqlGuard SECRET_TABLES)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_call_log`
--

DROP TABLE IF EXISTS `mcp_call_log`;
CREATE TABLE `mcp_call_log` (
  `id` bigint unsigned NOT NULL,
  `grant_id` int NOT NULL COMMENT 'mcp_grants.id (no foreign key: a log). A request refused before a grant is known — a bad or dead token — is not a row here; it goes to admin_audit_log (tool mcpOauth)',
  `user_id` tinyint NOT NULL COMMENT 'users.user the call acted as',
  `mcp_client_id` int NOT NULL,
  `tool` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the MCP tool called',
  `method` varchar(8) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'for a tool that calls a route: its HTTP method',
  `route` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'for a tool that calls a route: the path',
  `tier` tinyint DEFAULT NULL COMMENT 'lib/caseySensitivity tier of that route (0-3), when one applies',
  `args` text COLLATE utf8mb4_general_ci COMMENT 'the call''s arguments as JSON text, cut at 4 KB (so not always valid JSON — hence text). Never a header or a token',
  `args_truncated` tinyint(1) NOT NULL DEFAULT '0',
  `outcome` varchar(16) COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'started' COMMENT 'started | ok | error | refused. The row is INSERTED before the call runs (a failed insert means the call does not run) and updated after; a row left at started is a call that never reported back',
  `http_status` smallint DEFAULT NULL,
  `error` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `duration_ms` int DEFAULT NULL,
  `request_ip` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `finished_at` datetime DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='MCP OAuth: one row per tool call made through a grant, refused calls included (§8). Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_clients`
--

DROP TABLE IF EXISTS `mcp_clients`;
CREATE TABLE `mcp_clients` (
  `id` int NOT NULL,
  `client_id` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the client''s id: the HTTPS URL of its metadata document, exactly as presented. utf8mb4_bin: a URL path is case-sensitive. A longer id is REFUSED by the writer, never stored cut (sql_mode is not strict: two ids sharing 500 chars would become one client)',
  `client_name` varchar(200) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the name the client gives itself in its document — UNVERIFIED; show it as such, never as proof of who is asking',
  `redirect_uris` json NOT NULL COMMENT 'the return addresses listed in the document when last fetched (array of strings). A request is honoured only when its address is here AND on the approved list',
  `fetched_at` datetime NOT NULL COMMENT 'when the document was last fetched (UTC)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='MCP OAuth: client metadata documents fetched for /oauth/authorize (ref/MCP_OAUTH_DESIGN.md §7.4). One row per client id';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_drafts`
--

DROP TABLE IF EXISTS `mcp_drafts`;
CREATE TABLE `mcp_drafts` (
  `id` int NOT NULL,
  `grant_id` int NOT NULL COMMENT 'mcp_grants.id of the connection that filed it. The filing limit (20 an hour) is counted per connection on this column and created_at. A draft whose connection has ended is kept, never deleted by a cascade',
  `user_id` tinyint NOT NULL COMMENT 'users.user — the PERSON the filing connection acts as, and the only one who may open, change, send or discard the draft. Taken from the connection, never from an argument. Never an AI user: such a connection files no draft',
  `channel` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'email | sms, exactly (ck_mcp_drafts_channel compares bytes). Says what from_id and recipients hold',
  `from_id` int unsigned NOT NULL COMMENT 'what it is sent from: mailboxes.id when channel is email, phone_lines.id when sms. No foreign key. The person held Send access on it when the draft was filed; the send route asks again when it is sent',
  `recipients` json NOT NULL COMMENT 'who it goes to, in the shape the send route''s body takes. email: {"to": [address, …], "cc": [address, …]} — bare lower-case addresses, To and Cc together at most 5, no Bcc. sms: {"to": "2485550123"} — one US number, ten digits. What the AI named, unverified: show whose address or number each is before it is sent',
  `subject` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'email only (NULL on a text: ck_mcp_drafts_email_only): one line, never empty. For a reply filed without one, the subject the send route would write ("Re: …")',
  `body` mediumtext COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the message as PLAIN TEXT, written by the AI: at most 200,000 characters for an email, 1,000 for a text (checked by the writer). Never HTML: render it as text and send it as text (body_text / message), whatever it looks like',
  `in_reply_to_message_fk` bigint unsigned DEFAULT NULL COMMENT 'email only (NULL on a text): mail_messages.id of the stored message this answers, as POST /api/mail/send names it. No foreign key. The person could read that message when the draft was filed; the send route asks again',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when it was filed (UTC)',
  `send_started_at` datetime DEFAULT NULL COMMENT 'when the FIRST send was started from this draft: set once, by the owner''s own page just before it calls the send route (UTC), and never cleared. It says only that a send was STARTED: the message may or may not have gone out. sent_at is the record that it did. NULL: no send was started (send_starts is then 0)',
  `send_starts` smallint unsigned NOT NULL DEFAULT '0' COMMENT 'how many times a send was started from this draft: raised by one each time the owner''s own page is about to call the send route, and only ever raised (the route refuses at 200). 0: none. Each page remembers the number its own start was given, so a number it does not know is a start made elsewhere: the draft is then shown with a warning and sent only after the person says they checked',
  `sent_at` datetime DEFAULT NULL COMMENT 'set once, when the person sent it (UTC). NULL at filing. Never set together with discarded_at (ck_mcp_drafts_one_end)',
  `discarded_at` datetime DEFAULT NULL COMMENT 'set once, when the person discarded it or it was removed unsent (UTC). NULL at filing. Never set together with sent_at (ck_mcp_drafts_one_end)',
  `provider_message_id` varchar(512) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'what was sent, as the send route answered: provider_message_id of POST /api/mail/send, or the provider''s id of the text. NULL until sent, and NULL when the route gave none. A reference for a person to trace, never compared',
  CONSTRAINT `ck_mcp_drafts_channel` CHECK ((cast(`channel` as char charset binary) in (_utf8mb4'email',_utf8mb4'sms'))),
  CONSTRAINT `ck_mcp_drafts_email_only` CHECK (((`channel` = _utf8mb4'email') or ((`subject` is null) and (`in_reply_to_message_fk` is null)))),
  CONSTRAINT `ck_mcp_drafts_one_end` CHECK (((`sent_at` is null) or (`discarded_at` is null)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Message drafts (ref/MCP_OAUTH_DESIGN.md §15): ONE email or ONE text a connected AI app filed for the person it acts as, to read, change and send themselves under their own login. Filing sends nothing and nothing here is ever sent by the server on its own. Only the person (user_id) may open one. A row is sent once or discarded once, never both. Holds message text and recipients, never a secret. Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_grant_levels`
--

DROP TABLE IF EXISTS `mcp_grant_levels`;
CREATE TABLE `mcp_grant_levels` (
  `id` int NOT NULL,
  `grant_id` int NOT NULL,
  `level` varchar(16) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'read | write | send | dev (ref/MCP_OAUTH_DESIGN.md §5). App-validated',
  `granted_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when it was last ticked; a re-tick after expiry updates this row (history is in admin_audit_log, tool mcpOauth)',
  `expires_at` datetime DEFAULT NULL COMMENT 'NULL = lasts as long as the grant (read / write / send); dev lapses 30 days after its password step-up',
  `granted_by` tinyint NOT NULL COMMENT 'users.user who ticked it — the grant''s own user',
  `expiry_warned_at` datetime DEFAULT NULL COMMENT 'when the "lapses in a week" email went out for this expires_at; cleared on a re-tick',
  `removed_at` datetime DEFAULT NULL COMMENT 'set when the user narrows the grant; a removed level is off until re-ticked'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='MCP OAuth: the levels a grant holds, one row per grant and level (§5, §8). Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_grants`
--

DROP TABLE IF EXISTS `mcp_grants`;
CREATE TABLE `mcp_grants` (
  `id` int NOT NULL,
  `user_id` tinyint NOT NULL COMMENT 'users.user — who this connection acts as: the staff member who approved it (approved_by is NULL), or an AI user (users.user_type = 2) for whom a superuser approved it (approved_by is that superuser). Every call re-reads that users row: a disabled user''s grant is dead at once',
  `mcp_client_id` int NOT NULL,
  `auth_request_id` int DEFAULT NULL COMMENT 'the mcp_auth_requests row whose consent made this grant (its IP and user agent are the record of where the connection was started)',
  `redirect_uri` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the verified return address the grant was made through — what the user was shown',
  `resource` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the resource its tokens are good for, compared exactly (utf8mb4_bin); a token presented elsewhere is refused',
  `host` varchar(255) COLLATE utf8mb4_general_ci NOT NULL,
  `jwt_version` int NOT NULL COMMENT 'JWT_VERSION when the grant was made; a mismatch at use means everyone was logged out, and the grant is dead',
  `reset_risk_ack_at` datetime DEFAULT NULL COMMENT 'when the user accepted, on the consent pane, the warning that their own address is one YisraCase reads (a connection that reads mail can see a password-reset email). NULL = the warning did not apply or was not shown',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_used_at` datetime DEFAULT NULL COMMENT 'last successful token use (UTC); 30 idle days end the grant',
  `idle_warned_at` datetime DEFAULT NULL COMMENT 'when the "ends in a week" email went out for the current idle stretch; cleared on use',
  `revoked_at` datetime DEFAULT NULL COMMENT 'terminal: a revoked grant is never revived — the user connects again',
  `revoked_reason` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'user | admin | client (its own /oauth/revoke) | password_change | user_disabled | idle | code_replay | refresh_reuse | jwt_version',
  `revoked_by` tinyint DEFAULT NULL COMMENT 'users.user who revoked it; NULL when the system did',
  `approved_by` tinyint DEFAULT NULL COMMENT 'AI user B1: users.user of the superuser who approved a connection that acts as an AI user (user_id is then that AI user, users.user_type = 2, lib/userKind.js). NULL for a connection that acts for the person who approved it (user_id). Written once, when the connection is approved; never changed. Such a connection works only while this user is still an active superuser and user_id is still an active AI user, asked at every call and every token request; a row where this is set and user_id is not an AI user, or where user_id is an AI user and this is NULL, opens nothing. No foreign key'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='MCP OAuth: one row per connection a staff member approved (§8). Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_item_notices`
--

DROP TABLE IF EXISTS `mcp_item_notices`;
CREATE TABLE `mcp_item_notices` (
  `user_id` tinyint NOT NULL COMMENT 'users.user — the PERSON this row is about: the one who was told, and who flagged. The signed-in caller''s own id, never a value from a request. Not always the item''s owner: a filed snippet also opens for the people its owner named, and each of them has a row of their own',
  `kind` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'snippet | draft, exactly (ck_mcp_item_notices_kind compares bytes). Says which table item_id names: mcp_snippets or mcp_drafts',
  `item_id` int NOT NULL COMMENT 'mcp_snippets.id when kind is snippet, mcp_drafts.id when draft. No foreign key. Written only for an item that was waiting for this person at that moment; the row stays when the item is later discarded, sent or closed to them',
  `noticed_at` datetime DEFAULT NULL COMMENT 'when this person was first told the item arrived (UTC): set once and never changed. NULL: not told yet — the item is NEW to them and is offered once more by GET /api/ai-inbox/new',
  `flagged_at` datetime DEFAULT NULL COMMENT 'when this person flagged the item (UTC): set once, with flag_reason (ck_mcp_item_notices_flag), and never changed. NULL: not flagged. A flag alerts IT once and discards the item where this person may discard it',
  `flag_reason` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'why it was flagged, exactly one of (ck_mcp_item_notices_reason compares bytes): not_asked = I did not ask for this | wrong = it is wrong or misleading | other. NULL unless flagged_at is set. A word the person picked, never free text',
  `alerted_at` datetime DEFAULT NULL COMMENT 'when the alert to IT about this flag was recorded as raised (UTC): written after its row was found stored in system_alerts, the first time kept. NULL while flagged_at is set: no alert was stored, or the look for it failed or gave no answer in time — the same person flagging the item again then raises it once more; nothing else writes it. NULL when not flagged',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the row was first written (UTC)',
  CONSTRAINT `ck_mcp_item_notices_flag` CHECK (((`flagged_at` is null) = (`flag_reason` is null))),
  CONSTRAINT `ck_mcp_item_notices_kind` CHECK ((cast(`kind` as char charset binary) in (_utf8mb4'snippet',_utf8mb4'draft'))),
  CONSTRAINT `ck_mcp_item_notices_reason` CHECK (((`flag_reason` is null) or (cast(`flag_reason` as char charset binary) in (_utf8mb4'not_asked',_utf8mb4'wrong',_utf8mb4'other'))))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='"From your AI" (ref/MCP_OAUTH_DESIGN.md §16): one row per person and item a connected AI app filed that the person may open — a filed snippet (mcp_snippets) or a message draft (mcp_drafts). It holds when that person was first told the item arrived, whether they flagged it, and when IT was alerted of that flag. Ids and times only: no code, no message text, no recipient, never a secret. No foreign key: item_id names a row of one of two tables, by kind. A row is written by services/aiInbox.js only, and never deleted';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_snippet_openers`
--

DROP TABLE IF EXISTS `mcp_snippet_openers`;
CREATE TABLE `mcp_snippet_openers` (
  `owner_user_id` int NOT NULL COMMENT 'users.user — the person who named opener_user_id: the person whose AI connections filed the code, or who approved the connection of an AI user that filed it. Always a person, never an AI user. No foreign key',
  `opener_user_id` int NOT NULL COMMENT 'users.user — the person named. Never the owner. Counts only while this person is active staff (user_auth authorized…, user_type not 0), asked at every read. No foreign key',
  `added_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the owner last saved a list that holds this person (UTC). Saving replaces every row of the owner, so it is the time of the last save, not of the first naming'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6, §14.12): one row per person an owner has named. The owner is always a person: rows held under an AI user''s id name nobody. A named person may open, read and run, as themselves, the code that the owner''s AI connections filed (mcp_snippets.user_id = owner_user_id), and the code filed by a connection the owner approved for an AI user (mcp_snippets.user_id is that AI user; mcp_grants.approved_by of the filing grant = owner_user_id). A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner''s whole list at a time. Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_snippets`
--

DROP TABLE IF EXISTS `mcp_snippets`;
CREATE TABLE `mcp_snippets` (
  `id` int NOT NULL,
  `user_id` tinyint NOT NULL COMMENT 'users.user — the user the row is stored under: the user the filing connection acts as, a person or an AI user (users.user_type = 2). A person is the OWNER of the snippet: it opens for that person and for the people that person named (mcp_snippet_openers). An AI user never opens one: for its snippet the code and the routes take as owner the superuser who approved the filing connection (approved_by of the mcp_grants row that grant_id names, read at every read and never copied here); it opens for that superuser and for the people on that superuser''s own list. Where that grant is missing, is another user''s or names no approver, an AI user''s snippet opens for nobody (services/mcpSnippets.js openOwnerOf)',
  `grant_id` int NOT NULL COMMENT 'mcp_grants.id of the connection that filed it. A snippet whose connection is no longer live (ended, lapsed, signed out, its person de-authorised) is kept as history and read as withdrawn (services/mcpSnippets.js isRunnable) — never deleted, never cascaded',
  `client_name` varchar(200) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the connected app''s name (mcp_clients.client_name) when it was filed — a snapshot, and UNVERIFIED: the name the app gives itself',
  `title` varchar(120) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'one line, written by the AI. Longer is REFUSED by the writer, never stored cut',
  `purpose` text COLLATE utf8mb4_general_ci NOT NULL COMMENT 'what the AI SAYS the code does, in plain words (at most 2000 chars, checked by the writer). An UNVERIFIED claim: nothing checked it against the code — show it as the AI''s claim, never as a description of what the code does',
  `code` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the JavaScript, EXACTLY as filed: no trim, no normalisation, at most 100,000 bytes (checked by the writer). Text only — never compiled or run by the server; it runs in the person''s sealed box, if they choose',
  `code_sha256` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the code''s UTF-8 bytes, as filed — what the call log holds in place of the code',
  `replaces_id` int DEFAULT NULL COMMENT 'the earlier snippet OF THE SAME OWNER this one is a new version of (mcp_snippets.id; no foreign key). NULL = a first filing. Version = the length of this chain',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when it was filed (UTC)',
  `withdrawn_at` datetime DEFAULT NULL COMMENT 'set once, when the filing connection withdraws it or the person it opens for discards it (UTC): the owner of a person''s snippet, or for an AI user''s snippet the superuser who approved its connection; never a person named on a list. A withdrawn snippet is never offered to run. With the review_* columns, the only columns written after the INSERT',
  `review_status` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Casey''s read of the code (lib/snippetReview.js): pending | ok | caution | danger | failed. NULL = never asked. ok means only that the reviewing AI noticed no problem - ADVISORY, it gates nothing by itself. ok, caution and danger are final: a row is reviewed once',
  `review_json` mediumtext COLLATE utf8mb4_general_ci COMMENT 'the validated review as JSON text {verdict, summary, calls[{method, path, what}], concerns[]} - NULL unless review_status is ok, caution or danger. Written by an AI that read UNTRUSTED code: show it as text, never as markup, never as instructions',
  `review_model` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the model that wrote the review; NULL when none was asked',
  `review_started_at` datetime DEFAULT NULL COMMENT 'when the latest review attempt was claimed (UTC). A pending row older than two minutes may be claimed again; also what the hourly limit counts: per person (user_id) for a person''s snippets, and for code an AI user''s connection filed per the superuser who approved that connection (mcp_grants.approved_by), apart from that superuser''s own snippets',
  `reviewed_at` datetime DEFAULT NULL COMMENT 'when the latest attempt ended, final or failed (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Snippet box (ref/MCP_OAUTH_DESIGN.md §13, §14.12): code a connected AI app filed, for people to read and run themselves under their own login. What was FILED never changes: an edit is a new row (replaces_id). After the INSERT only withdrawn_at and the review_* columns are written. A snippet filed by a person''s connection opens for that person (user_id) and the people that person named (mcp_snippet_openers). One filed by a connection that acts as an AI user (user_id is that AI user, users.user_type = 2) opens for the superuser who approved the connection (mcp_grants.approved_by) and the people that superuser named, never for the AI user. Sensitive tier (lib/sqlGuard)';

-- --------------------------------------------------------

--
-- Table structure for table `mcp_tokens`
--

DROP TABLE IF EXISTS `mcp_tokens`;
CREATE TABLE `mcp_tokens` (
  `id` bigint unsigned NOT NULL,
  `token_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the token. The token itself is never stored',
  `kind` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'code (60 s, single use) | access (60 min) | refresh (30 idle days, rotated on every use)',
  `grant_id` int NOT NULL,
  `auth_request_id` int DEFAULT NULL COMMENT 'kind=code only: the mcp_auth_requests row whose PKCE challenge the token request must answer',
  `rotated_from` bigint unsigned DEFAULT NULL COMMENT 'kind=refresh only: the id of the refresh token this one replaced (NULL for the first of a grant, and on code and access rows). UNIQUE: a refresh token has one successor. A spent refresh presented again is reuse once its 60 s window has passed OR its successor refresh has been used; using the successor ACCESS token does not close the window',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` datetime NOT NULL,
  `spent_at` datetime DEFAULT NULL COMMENT 'a code or a refresh token is spent once. A spent token presented again is REUSE and revokes the grant — except a refresh repeat inside successor_until',
  `successor_enc` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci COMMENT 'kind=refresh, spent: the pair issued in its place, ENCv1 ciphertext (lib/credentialCrypto), USABLE for 60 s (successor_until) so a lost response can be answered again. Cleared when the successor is used, when the grant is revoked, at the grant''s next refresh after the window, or by the daily sweep an hour after it. The ONLY token material stored anywhere, and never in clear',
  `successor_until` datetime DEFAULT NULL COMMENT 'the end of that 60 s window (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='MCP OAuth: authorization codes, access and refresh tokens, by hash (§7.3). Spent code and refresh rows are KEPT until their grant is dead — deleting one turns a replayed stolen token into an unknown token and loses the theft signal. Denied to every session key (lib/sqlGuard SECRET_TABLES)';

-- --------------------------------------------------------

--
-- Table structure for table `mytable`
--

DROP TABLE IF EXISTS `mytable`;
CREATE TABLE `mytable` (
  `Full Name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Zoom link` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Last Name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `URL%20ready` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Type` tinyint NOT NULL,
  `Address1` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Address2` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `City` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `State` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Zip` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Email` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `Phone` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `page_visit_salts`
--

DROP TABLE IF EXISTS `page_visit_salts`;
CREATE TABLE `page_visit_salts` (
  `day` date NOT NULL COMMENT 'the UTC day this key serves (UTC_DATE() when it was made)',
  `salt` binary(32) NOT NULL COMMENT '32 random bytes (crypto.randomBytes). Never logged, never sent',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the day''s first visit made it (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Leads L3a: the key of page_visits.visitor_day_hash, one random key per UTC day, made by the first visit of that day (services/pageVisitService.js). A new day''s first visit deletes every row before yesterday. A KEY: with it a known address and user agent can be tested against that day''s visits. Sensitive tier (lib/sqlGuard.js)';

-- --------------------------------------------------------

--
-- Table structure for table `page_visits`
--

DROP TABLE IF EXISTS `page_visits`;
CREATE TABLE `page_visits` (
  `id` bigint unsigned NOT NULL,
  `token` char(22) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'lib/token.js generateToken, answered to the page that made the visit and held there in a variable only (no cookie, no browser storage). Leads L3c sends it back with a booking. Not a credential: it reads nothing. _bin: case-sensitive',
  `kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'what was visited: booking = a public booking page. App-validated (lib/pageVisit.js KINDS), not DB-enforced',
  `target_id` int unsigned NOT NULL COMMENT 'the row visited: booking_views.id while kind is booking. No foreign key',
  `host` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the host name the page was served on, as the request says it (lib/frontDoor.js hostOf), lower case. A name only: no path, no query',
  `visited_at` datetime NOT NULL COMMENT 'when the page reported the visit (UTC, the server''s clock)',
  `src` varchar(30) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the page''s attribution tag (?src=, else the pinned address''s default), in the shape of lib/bookingSrc.js; NULL = none or not of that shape',
  `utm_source` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT '?utm_source= of the page''s own address, trimmed and lower-cased; letters, digits, space and _ . + - only, at most 64 (lib/pageVisit.js); NULL = none or anything else',
  `utm_medium` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT '?utm_medium=, by the rule of utm_source',
  `utm_campaign` varchar(64) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT '?utm_campaign=, by the rule of utm_source',
  `ref_host` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the HOST NAME of the page the visitor came from (document.referrer), lower case; never its path or query. For an embedded page: the site that embeds it. NULL = none, or not a host name',
  `ad` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'google = the address carried a gclid, facebook = an fbclid; the click id itself is never sent or stored. NULL = neither',
  `visitor_day_hash` char(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the same visitor on the same UTC day reads the same: the first 16 hex characters of HMAC-SHA256 over the client address and user agent under that day''s key (page_visit_salts). Neither input is stored; the key is deleted after its second day, and nothing links two days. NULL = the request had no client address',
  `appt_id` int DEFAULT NULL COMMENT 'appts.appt_id of the appointment booked on this visit. Unused until leads L3c; NULL = none. No foreign key'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Leads L3a: one row per load of a public page that ran the page''s script (POST /api/book/:slug/visit, services/pageVisitService.js). PRIVACY CONTRACT: no IP address, no user agent, no full URL, no query string, no click id, no contact — only what the columns below say. A page that runs no script (a link preview, most robots) is not counted. Written once, never updated, except appt_id (leads L3c)';

-- --------------------------------------------------------

--
-- Table structure for table `pages`
--

DROP TABLE IF EXISTS `pages`;
CREATE TABLE `pages` (
  `id` int unsigned NOT NULL,
  `slug` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('draft','live') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'draft',
  `hook_slug` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `thankyou_url` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `meta_title` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `payment_failed`
--

DROP TABLE IF EXISTS `payment_failed`;
CREATE TABLE `payment_failed` (
  `id` int unsigned NOT NULL,
  `name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `amount` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `date` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `clio` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phase_c_backup_20260526`
--

DROP TABLE IF EXISTS `phase_c_backup_20260526`;
CREATE TABLE `phase_c_backup_20260526` (
  `log_id` int NOT NULL,
  `orig_log_link_type` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `orig_log_link_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `orig_log_link` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `backed_up_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_event_log`
--

DROP TABLE IF EXISTS `phone_event_log`;
CREATE TABLE `phone_event_log` (
  `id` int unsigned NOT NULL,
  `provider` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `provider_ref` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `provider_event_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `event_type` enum('sms','call') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `direction` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `from_number` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `to_number` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `other_party` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `line_number` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci GENERATED ALWAYS AS (if((`direction` = _utf8mb4'incoming'),`to_number`,`from_number`)) VIRTUAL COMMENT 'S-PH: the firm line this event belongs to (incoming → to_number, else from_number) - equal to raw_extra.line on every live row. Joins phone_lines.phone_number by plain equality; no match = an orphan (a number that is not a phone_lines row), invisible in the Comms phone tab. Indexed with processed_at (idx_phone_event_line). Code names this column directly (generated-column substitution for the base expression is collation-fragile) and forces the index on per-line walks',
  `body` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `suppressed` tinyint(1) NOT NULL DEFAULT '0',
  `suppressed_by` json DEFAULT NULL,
  `log_id` int DEFAULT NULL,
  `raw_extra` json DEFAULT NULL,
  `processed_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `delivery_state` varchar(12) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'outbound delivery, normalized by phoneDeliveryService: pending|sent|delivered|failed. NULL = incoming row, call, or never synced. Vocabulary: ref/PHONE_DELIVERY_DESIGN.md §3',
  `delivery_reason` varchar(16) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'failure reason (delivery_state=failed): unreachable|opted_out|spam_content|sender_flagged|unknown',
  `delivery_code` varchar(32) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'raw provider error code (e.g. SMS-CAR-411). Tooltip/forensics only — only the provider adapter may interpret it',
  `delivery_checked_at` datetime DEFAULT NULL COMMENT 'last phone_outbound_sync stamp (UTC)'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_ingest_executions`
--

DROP TABLE IF EXISTS `phone_ingest_executions`;
CREATE TABLE `phone_ingest_executions` (
  `id` bigint unsigned NOT NULL,
  `event_log_id` int unsigned DEFAULT NULL,
  `status` enum('logged','suppressed','error','duplicate') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `log_id` int DEFAULT NULL,
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `metadata` json DEFAULT NULL,
  `raw_input` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `action_failure_count` int unsigned GENERATED ALWAYS AS (coalesce(json_length(json_search(json_extract(`metadata`,_utf8mb4'$.action_outcomes[*].status'),_utf8mb4'all',_utf8mb4'failed')),0)) VIRTUAL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_ingest_rule_actions`
--

DROP TABLE IF EXISTS `phone_ingest_rule_actions`;
CREATE TABLE `phone_ingest_rule_actions` (
  `id` int unsigned NOT NULL,
  `rule_id` int unsigned NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `position` int NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `action_type` enum('workflow','sequence','hook','internal_function','http') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `config` json NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_ingest_rule_changes`
--

DROP TABLE IF EXISTS `phone_ingest_rule_changes`;
CREATE TABLE `phone_ingest_rule_changes` (
  `id` bigint unsigned NOT NULL,
  `rule_id` int unsigned NOT NULL COMMENT 'phone_ingest_rules.id. No FK: the row outlives a deleted rule',
  `change_kind` varchar(20) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'create|update|activate|deactivate|delete|duplicate|action_add|action_update|action_delete (app-validated)',
  `action_id` int unsigned DEFAULT NULL COMMENT 'the phone_ingest_rule_actions row, for the action_* kinds',
  `duplicated_from_rule_id` int unsigned DEFAULT NULL COMMENT 'duplicate: the source rule',
  `actor_user_id` int DEFAULT NULL COMMENT 'users.user of a staff JWT; NULL for an API key',
  `actor_key_id` int DEFAULT NULL COMMENT 'api_keys.id of a machine caller; NULL for staff and the internal key',
  `actor_label` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'the username, or api_key:<label>',
  `changed_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `definition_updated_at` datetime(3) DEFAULT NULL COMMENT 'the rule edit stamp AFTER this change; NULL for delete',
  `before_json` json DEFAULT NULL COMMENT '{rule, actions} before; NULL for create and duplicate. http url and literal header values redacted; over 256 KB a size + sha256 marker',
  `after_json` json DEFAULT NULL COMMENT '{rule, actions} after; NULL for delete. Same redaction and cap'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='APPEND-ONLY change log of phone ingest rule definitions: one row per real change (the rule fields or its action rows), before and after, with the actor, written inside the edit transaction (services/ingestRuleChangeLog.js). The app never UPDATEs or DELETEs a row.';

-- --------------------------------------------------------

--
-- Table structure for table `phone_ingest_rules`
--

DROP TABLE IF EXISTS `phone_ingest_rules`;
CREATE TABLE `phone_ingest_rules` (
  `id` int unsigned NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `position` int NOT NULL DEFAULT '0',
  `match_mode` enum('conditions','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'conditions',
  `match_config` json DEFAULT NULL,
  `transform_mode` enum('passthrough','mapper','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'passthrough',
  `transform_config` json DEFAULT NULL,
  `match_count` int NOT NULL DEFAULT '0',
  `last_matched_at` datetime DEFAULT NULL,
  `last_modified_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'NOT an edit stamp: ON UPDATE moves it on every match (the match_count bump), and an action edit never moves it. The edit stamp is definition_updated_at.',
  `definition_updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'THE EDIT STAMP: last real definition change (the rule fields or any of its action rows). Every match bumps updated_at; this column is the edit stamp. Set only by services/ingestRuleChangeLog.js, inside the edit transaction, strictly increasing; the stale-edit precondition (expected_base) compares it. Rows that predate 2026-10-27 were backfilled from updated_at (an upper bound on their last edit).'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_lines`
--

DROP TABLE IF EXISTS `phone_lines`;
CREATE TABLE `phone_lines` (
  `id` tinyint unsigned NOT NULL,
  `phone_number` char(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `provider` enum('ringcentral','quo') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `display_name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `provider_id` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `credential_id` int NOT NULL,
  `mms_capable` tinyint(1) NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_log_suppressions`
--

DROP TABLE IF EXISTS `phone_log_suppressions`;
CREATE TABLE `phone_log_suppressions` (
  `id` int unsigned NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `match_mode` enum('conditions','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'conditions',
  `match_config` json DEFAULT NULL,
  `match_count` int NOT NULL DEFAULT '0',
  `last_matched_at` datetime DEFAULT NULL,
  `last_modified_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `phone_read_state`
--

DROP TABLE IF EXISTS `phone_read_state`;
CREATE TABLE `phone_read_state` (
  `user` tinyint NOT NULL COMMENT '-1 = the SHARED rows, which alone decide read / unread; else users.user (FK by convention) = who marked it. A query that decides unread binds -1, never the caller, like mail_read_state',
  `line_number` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'phone_lines.phone_number = phone_event_log.line_number (10 digits): read state is per LINE — the same outside number on two lines is two conversations (the Phone tab lists them so). ''*'' with other_party ''*'' = the global baseline: user -1, the shared one (every write locks it first); a real user, theirs as seeded on 2026-11-16',
  `other_party` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'phone_event_log.other_party. ''*'' = the line''s "Mark all read" baseline (every conversation on the line read through read_through_id, unless its own row says otherwise)',
  `read_through_id` int unsigned NOT NULL COMMENT 'phone_event_log.id: in a user -1 row, events of the conversation with id <= this are read for everyone. UNREAD when the newest incoming text or missed/unanswered incoming call has a larger id. A conversation''s own row WINS over the baselines; 0 in it = marked unread by hand. In a person''s row: the value their last mark left. Writers: phoneCommsService setConversationRead / setLinesRead only',
  `read_at` datetime NOT NULL COMMENT 'UTC (the pool runs UTC) — when the row was last written'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Read state of the Comms Phone tab, SHARED (Fred 2026-12-30): the rows with user = -1 say how far each conversation = (line, outside number) is read, for everyone who can read the line. Rows with a real user = what that person last did, read_at = when: history for the open conversation''s "Read by" line, they decide nothing. Rows outlive their events (no FK) — harmless. The rule lives in services/phoneCommsService.js "READ STATE"; the -1 is SHARED_READER in lib/mailReadState.js; manual/08-Admin-Tools/08-mailboxes.md "Phone lines — Comms"';

-- --------------------------------------------------------

--
-- Table structure for table `pipeline_stage_requirements`
--

DROP TABLE IF EXISTS `pipeline_stage_requirements`;
CREATE TABLE `pipeline_stage_requirements` (
  `id` int unsigned NOT NULL,
  `stage_id` int unsigned NOT NULL,
  `requirement_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `internal_label` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `client_label` varchar(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `client_visible` tinyint(1) NOT NULL DEFAULT '1',
  `required` tinyint(1) NOT NULL DEFAULT '1',
  `owner` enum('client','staff','system') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'client',
  `kind` enum('task','event') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'task',
  `hint` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `effort` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `group_label` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `detector` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `detector_config` json DEFAULT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `pipeline_stages`
--

DROP TABLE IF EXISTS `pipeline_stages`;
CREATE TABLE `pipeline_stages` (
  `id` int unsigned NOT NULL,
  `template_id` int unsigned NOT NULL,
  `stage_number` int NOT NULL,
  `stage_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `internal_label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `client_label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `case_stage` enum('Open','Pending','Filed','Concluded','Closed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `client_visible` tinyint(1) NOT NULL DEFAULT '1',
  `is_terminal` tinyint(1) NOT NULL DEFAULT '0',
  `lane` enum('main','offramp') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'main' COMMENT 'R1 projection axis: main = happy path (feeds getPipeline.upcoming); offramp = reachable from anywhere, never projected as next. Position/history are lane-agnostic.',
  `default_rec` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `config` json DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `pipeline_templates`
--

DROP TABLE IF EXISTS `pipeline_templates`;
CREATE TABLE `pipeline_templates` (
  `id` int unsigned NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `case_type` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `case_subtype` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `role` enum('intake','case') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'case',
  `is_default` tinyint(1) NOT NULL DEFAULT '0',
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `portal_access_log`
--

DROP TABLE IF EXISTS `portal_access_log`;
CREATE TABLE `portal_access_log` (
  `id` int unsigned NOT NULL,
  `contact_id` int unsigned DEFAULT NULL,
  `case_id` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `route` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `method` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `status` smallint DEFAULT NULL,
  `event` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `meta` json DEFAULT NULL,
  `ip` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `portal_cards`
--

DROP TABLE IF EXISTS `portal_cards`;
CREATE TABLE `portal_cards` (
  `id` int unsigned NOT NULL,
  `card_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `title` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `body_type` enum('template','coded') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'template',
  `body_template` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `coded_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `link_url` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `link_label` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `conditions` json DEFAULT NULL,
  `placement` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'case',
  `sort` int NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id of the brand whose client portal shows this card; NULL = the firm''s portal. A card is on ONE portal and each portal renders only its own (lib/portalBrand.cardScope, read by lib/portalCardEngine.renderCards). Set in Portal Manager. card_key stays unique across all portals. No FK: brands are deactivated, never deleted',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `portal_login_pins`
--

DROP TABLE IF EXISTS `portal_login_pins`;
CREATE TABLE `portal_login_pins` (
  `id` int unsigned NOT NULL,
  `contact_id` int unsigned NOT NULL,
  `channel` enum('sms','email') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `destination` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `pin_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `expires_at` datetime NOT NULL,
  `attempts` tinyint unsigned NOT NULL DEFAULT '0',
  `consumed_at` datetime DEFAULT NULL,
  `ip` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `query_log`
--

DROP TABLE IF EXISTS `query_log`;
CREATE TABLE `query_log` (
  `id` int NOT NULL,
  `timestamp` datetime DEFAULT CURRENT_TIMESTAMP,
  `username` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `password` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `auth_status` enum('authorized','unauthorized') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `query` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `ip_address` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `auth_type` enum('jwt','api key','password','unknown') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'unknown'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `rc_messages_log`
--

DROP TABLE IF EXISTS `rc_messages_log`;
CREATE TABLE `rc_messages_log` (
  `id` int NOT NULL,
  `type` enum('sms','mms') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `from_number` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `to_number` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `attachment_filename` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `attachment_url` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `status` enum('success','error') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `rc_response` json DEFAULT NULL,
  `error_message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `timestamp` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `sent_by` tinyint DEFAULT NULL COMMENT 'Who sent this outgoing message (Follow-ups F1b, 2026-12): users.user of the signed-in staff member who typed and sent it; 0 = an automation or an API-key caller (users.user 0 = Automations); NULL = written before F1b, or a send path that states nothing (the legacy /ringcentral shims) - never read as staff or as automation. lib/sentBy.js. Written by phoneService.sendSms / sendMms.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `rc_sms_log`
--

DROP TABLE IF EXISTS `rc_sms_log`;
CREATE TABLE `rc_sms_log` (
  `id` bigint unsigned NOT NULL,
  `from_number` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `to_number` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `status` enum('success','failed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `rc_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `sent_by` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `readonly_api_keys`
--

DROP TABLE IF EXISTS `readonly_api_keys`;
CREATE TABLE `readonly_api_keys` (
  `id` int NOT NULL,
  `key_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `key_prefix` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `created_by` int NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` datetime NOT NULL,
  `revoked_at` datetime DEFAULT NULL,
  `last_used_at` datetime DEFAULT NULL,
  `use_count` int NOT NULL DEFAULT '0',
  `scopes` json DEFAULT NULL COMMENT 'Key scopes (access-control B1): NULL = legacy full surface; else a JSON array of scope strings — surface (sql.ro, scratch, alert, temp.*), route:/<path>, or a capability name. Vocabulary: lib/capabilities.js KEY_SCOPES.',
  `parent_key_id` int DEFAULT NULL COMMENT 'Delegation (access-control D1): NULL = a root key (SU-minted); else the id of the keys.mint key that minted this child. A child is refused at auth once its parent is revoked or expired; its effective scopes = own ∩ parent ∩ (sql.ro, scratch, alert). FK RESTRICT: no hard delete of a parent.'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `readonly_query_log`
--

DROP TABLE IF EXISTS `readonly_query_log`;
CREATE TABLE `readonly_query_log` (
  `id` bigint NOT NULL,
  `api_key_id` int DEFAULT NULL COMMENT 'readonly_api_keys.id: the session key that made the call. NULL when a connection made it (grant_id). The code writes exactly one of the two (services/devTools/queryLog.js); no CHECK constraint',
  `grant_id` int DEFAULT NULL COMMENT 'mcp_grants.id: the AI connection that made the call (MCP OAuth). NULL for a session key (api_key_id). No foreign key: a log, as mcp_call_log.grant_id',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `ip` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `sql_text` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `params_json` json DEFAULT NULL,
  `row_count` int DEFAULT NULL,
  `duration_ms` int DEFAULT NULL,
  `status` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `sensitive_key` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = the caller could read the sensitive tables: a session key holding sql.ro.sensitive (access SEC-3), or a connection allowed them',
  `error_text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `redirects`
--

DROP TABLE IF EXISTS `redirects`;
CREATE TABLE `redirects` (
  `id` int unsigned NOT NULL,
  `slug` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `target_url` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `hit_count` int unsigned NOT NULL DEFAULT '0',
  `expires_at` datetime DEFAULT NULL,
  `created_by` int unsigned DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `report_definition_versions`
--

DROP TABLE IF EXISTS `report_definition_versions`;
CREATE TABLE `report_definition_versions` (
  `id` int unsigned NOT NULL,
  `report_id` int unsigned NOT NULL,
  `version_no` int unsigned NOT NULL,
  `report_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `title` varchar(150) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `category` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'General',
  `kind` enum('report','view') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'report',
  `visibility` enum('private','shared') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'shared',
  `sql_text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `params` json DEFAULT NULL,
  `columns_meta` json DEFAULT NULL,
  `viz` json DEFAULT NULL,
  `caveats` json DEFAULT NULL,
  `row_limit` int unsigned NOT NULL DEFAULT '1000',
  `is_active` tinyint(1) NOT NULL DEFAULT '1',
  `source` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'manual',
  `change_note` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `snapshot_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `report_definitions`
--

DROP TABLE IF EXISTS `report_definitions`;
CREATE TABLE `report_definitions` (
  `id` int unsigned NOT NULL,
  `report_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `title` varchar(150) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `category` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'General',
  `kind` enum('report','view') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'report',
  `visibility` enum('private','shared') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'shared',
  `sql_text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `params` json DEFAULT NULL,
  `columns_meta` json DEFAULT NULL,
  `viz` json DEFAULT NULL,
  `caveats` json DEFAULT NULL,
  `row_limit` int unsigned NOT NULL DEFAULT '1000',
  `is_active` tinyint(1) NOT NULL DEFAULT '1',
  `created_by` int DEFAULT NULL,
  `updated_by` int DEFAULT NULL,
  `source` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'manual',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `is_locked` tinyint(1) NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `report_runs`
--

DROP TABLE IF EXISTS `report_runs`;
CREATE TABLE `report_runs` (
  `id` bigint unsigned NOT NULL,
  `report_id` int unsigned DEFAULT NULL,
  `report_key` varchar(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `run_by` int DEFAULT NULL,
  `params_json` json DEFAULT NULL,
  `sql_text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `row_count` int DEFAULT NULL,
  `duration_ms` int DEFAULT NULL,
  `status` varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `error_text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `request_idempotency`
--

DROP TABLE IF EXISTS `request_idempotency`;
CREATE TABLE `request_idempotency` (
  `id` bigint unsigned NOT NULL,
  `user_id` tinyint NOT NULL COMMENT 'users.user of the acting staff member; 0 (Automations) when the request carries no staff user, e.g. an x-api-key caller. Part of the unique key: one user can never replay another user''s result',
  `scope` varchar(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'operation name, one fixed literal chosen server-side per route (tasks.create, appts.create, ...). Never read from the request, so a caller cannot aim a key at another operation',
  `idem_key` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'opaque key from the Idempotency-Key request header. utf8mb4_bin (not the table default general_ci) because it is a token, never a join key: two keys differing only in case must stay two keys. App-validated to 8-100 chars of [A-Za-z0-9._:-] before any write — sql_mode is relaxed, so a longer key would store TRUNCATED and alias two keys into one false replay',
  `status` enum('in_flight','applied') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'in_flight' COMMENT 'in_flight = claimed, outcome not yet known; applied = the operation committed and `result` holds its canonical response. An operation that FAILED deletes its row, so the key is reusable. A row left in_flight (process died between claim and settle) is the UNKNOWN outcome: a repeat is refused 409 and the row is never taken over — a takeover is the double-apply this table exists to prevent',
  `result` json DEFAULT NULL COMMENT 'the canonical route result, replayed value-for-value to a repeat of the same key (MySQL re-orders JSON object keys on write, so the replayed bytes are not identical - compare key-order-insensitively). Never auth/session material and never raw sensitive evidence',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'claim time, then settle time. The in_flight staleness window is measured from it SERVER-side (TIMESTAMPDIFF against NOW()), never in JS'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Request idempotency claims: makes a wired create exactly-once per caller-minted key. lib/requestIdempotency.js';

-- --------------------------------------------------------

--
-- Table structure for table `ringcentral_temp`
--

DROP TABLE IF EXISTS `ringcentral_temp`;
CREATE TABLE `ringcentral_temp` (
  `id` int NOT NULL,
  `data` json NOT NULL,
  `time` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `rw_scratch`
--

DROP TABLE IF EXISTS `rw_scratch`;
CREATE TABLE `rw_scratch` (
  `id` bigint NOT NULL,
  `ns` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'default',
  `k` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `v` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `meta` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `scheduled_jobs`
--

DROP TABLE IF EXISTS `scheduled_jobs`;
CREATE TABLE `scheduled_jobs` (
  `id` bigint NOT NULL,
  `type` enum('one_time','recurring','workflow_resume','sequence_step','hook_retry') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `scheduled_time` datetime NOT NULL,
  `status` enum('pending','running','completed','failed','cancelled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'pending',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `data` json NOT NULL,
  `recurrence_rule` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `workflow_execution_id` bigint DEFAULT NULL,
  `sequence_enrollment_id` bigint unsigned DEFAULT NULL,
  `attempts` int DEFAULT '0',
  `max_attempts` int DEFAULT '3',
  `backoff_seconds` int DEFAULT '300',
  `max_executions` int DEFAULT NULL COMMENT 'Stop recurring job after this many successful executions. NULL = no limit.',
  `expires_at` datetime DEFAULT NULL COMMENT 'Stop recurring job after this datetime. NULL = no expiry.',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `execution_count` int NOT NULL DEFAULT '0',
  `idempotency_key` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `seq_steps`
--

DROP TABLE IF EXISTS `seq_steps`;
CREATE TABLE `seq_steps` (
  `seq_step_id` int unsigned NOT NULL,
  `seq_step_seq_id` int NOT NULL,
  `seq_step_number` int NOT NULL,
  `seq_step_delay` int unsigned NOT NULL,
  `seq_step_action` enum('sms','email','status','alert') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_step_from` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_step_to` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_step_text` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `seq_steps`
--
DELIMITER $$
CREATE TRIGGER `insert_seq_type_steps` AFTER INSERT ON `seq_steps` FOR EACH ROW BEGIN
    UPDATE seq_types
    SET seq_type_steps = (
        SELECT COUNT(*)
        FROM seq_steps
        WHERE seq_step_seq_id = NEW.seq_step_seq_id
    )
    WHERE seq_type_id = NEW.seq_step_seq_id;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `update_seq_type_steps` AFTER UPDATE ON `seq_steps` FOR EACH ROW BEGIN
    UPDATE seq_types
    SET seq_type_steps = (
        SELECT COUNT(*)
        FROM seq_steps
        WHERE seq_step_seq_id = NEW.seq_step_seq_id
    )
    WHERE seq_type_id = NEW.seq_step_seq_id;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `seq_types`
--

DROP TABLE IF EXISTS `seq_types`;
CREATE TABLE `seq_types` (
  `seq_type_id` int unsigned NOT NULL,
  `seq_type_name` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_type_trig_table` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_type_trig_link` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_type_trig_col` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_type_trig_op` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_type_trig_val` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_type_steps` int NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequence_enrollments`
--

DROP TABLE IF EXISTS `sequence_enrollments`;
CREATE TABLE `sequence_enrollments` (
  `id` bigint unsigned NOT NULL,
  `template_id` int unsigned NOT NULL,
  `contact_id` int unsigned NOT NULL,
  `appt_id` int DEFAULT NULL,
  `signing_request_id` int unsigned DEFAULT NULL,
  `trigger_data` json DEFAULT NULL,
  `status` enum('active','completed','cancelled') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active',
  `current_step` int unsigned DEFAULT '1',
  `total_steps` int unsigned NOT NULL DEFAULT '0',
  `cancel_reason` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `enrolled_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `completed_at` datetime DEFAULT NULL,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `template_version` int NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequence_step_log`
--

DROP TABLE IF EXISTS `sequence_step_log`;
CREATE TABLE `sequence_step_log` (
  `id` bigint unsigned NOT NULL,
  `enrollment_id` bigint unsigned NOT NULL,
  `step_id` int unsigned NOT NULL,
  `step_number` int NOT NULL,
  `status` enum('sent','skipped','failed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `skip_reason` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `action_config_resolved` json DEFAULT NULL,
  `output_data` json DEFAULT NULL,
  `error_message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `duration_ms` int DEFAULT '0',
  `scheduled_at` datetime DEFAULT NULL,
  `executed_at` datetime DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequence_steps`
--

DROP TABLE IF EXISTS `sequence_steps`;
CREATE TABLE `sequence_steps` (
  `id` int unsigned NOT NULL,
  `template_id` int unsigned NOT NULL,
  `step_number` int NOT NULL,
  `action_type` enum('sms','email','task','internal_function','webhook','start_workflow') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `action_config` json NOT NULL,
  `timing` json NOT NULL,
  `condition` json DEFAULT NULL,
  `fire_guard` json DEFAULT NULL,
  `error_policy` json DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `version` int NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequence_template_types`
--

DROP TABLE IF EXISTS `sequence_template_types`;
CREATE TABLE `sequence_template_types` (
  `type` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `priority_fields` json NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequence_template_versions`
--

DROP TABLE IF EXISTS `sequence_template_versions`;
CREATE TABLE `sequence_template_versions` (
  `template_id` int unsigned NOT NULL,
  `version` int NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `type` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `template_condition` json DEFAULT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `test_input` json DEFAULT NULL,
  `published_at` datetime DEFAULT NULL,
  `published_by` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `retired_at` datetime DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequence_templates`
--

DROP TABLE IF EXISTS `sequence_templates`;
CREATE TABLE `sequence_templates` (
  `id` int unsigned NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `type` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `filters` json DEFAULT NULL,
  `condition` json DEFAULT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `test_input` json DEFAULT NULL,
  `capture_mode` enum('off','capturing') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'off',
  `captured_input` json DEFAULT NULL,
  `captured_at` datetime DEFAULT NULL,
  `current_version` int NOT NULL DEFAULT '0',
  `draft_version` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `sequences`
--

DROP TABLE IF EXISTS `sequences`;
CREATE TABLE `sequences` (
  `seq_id` int unsigned NOT NULL,
  `seq_type` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_status` enum('active','aborted','resolved','complete') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_next_step` tinyint NOT NULL,
  `seq_link` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_client` int unsigned NOT NULL,
  `seq_case` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_start_date` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `settings`
--

DROP TABLE IF EXISTS `settings`;
CREATE TABLE `settings` (
  `setting_id` int unsigned NOT NULL,
  `setting_name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `setting_data` json NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `shared_namespaces`
--

DROP TABLE IF EXISTS `shared_namespaces`;
CREATE TABLE `shared_namespaces` (
  `ns` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'namespace name, ^[a-z0-9][a-z0-9_-]{0,63}$ (route-enforced); utf8mb4_bin so case never folds two names together (it is still PAD SPACE, so trailing spaces would: the pattern refusing spaces keeps every name distinct)',
  `description` varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'what the namespace is for (free text, shown in listings)',
  `write_mode` enum('staff','creator','own_key') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'staff' COMMENT 'who may write values: staff = any staff; creator = created_by or a firm.settings holder; own_key = each user only the key equal to their users.user (firm.settings any). App-validated (relaxed sql_mode stores an unknown value as an empty string, which writes refuse)',
  `max_value_bytes` int unsigned NOT NULL DEFAULT '65536' COMMENT 'largest value (UTF-8 bytes) a write may store; refused at the route BEFORE SQL (relaxed sql_mode would truncate silently). 1..1048576',
  `max_keys` int unsigned NOT NULL DEFAULT '1000' COMMENT 'most keys the namespace may hold; a create beyond it is refused. 1..10000',
  `created_by` tinyint NOT NULL COMMENT 'users.user who created it (manages it, with firm.settings holders)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Shared values: staff-created namespaces of staff-written key/value pairs (routes/api.shared.js). Values are UNTRUSTED text: render with textContent, never as HTML. Not config: app_settings is.';

-- --------------------------------------------------------

--
-- Table structure for table `shared_values`
--

DROP TABLE IF EXISTS `shared_values`;
CREATE TABLE `shared_values` (
  `ns` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'shared_namespaces.ns (FK, cascade delete)',
  `k` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'key within the namespace, ^[a-z0-9][a-z0-9_-]{0,63}$ (route-enforced); utf8mb4_bin',
  `v` mediumtext COLLATE utf8mb4_general_ci NOT NULL COMMENT 'the value, verbatim (UNTRUSTED staff-written text; size capped per namespace by the route)',
  `rev` int unsigned NOT NULL DEFAULT '1' COMMENT 'compare-and-set revision: 1 on create, +1 per write; a write names the rev it read and is refused (409) when it moved',
  `updated_by` tinyint NOT NULL COMMENT 'users.user of the last writer, stamped by the server from the JWT (a live View-as: the target user)',
  `updated_act` tinyint DEFAULT NULL COMMENT 'users.user of the human behind a live View-as session that made the last write; NULL otherwise',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Shared values (routes/api.shared.js): one row per key. UNTRUSTED staff-written text — render with textContent. Kept out of update_db / insert_db / query_db.';

-- --------------------------------------------------------

--
-- Table structure for table `shared_values_history`
--

DROP TABLE IF EXISTS `shared_values_history`;
CREATE TABLE `shared_values_history` (
  `id` bigint unsigned NOT NULL,
  `ns` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'shared_namespaces.ns at the time of the write (no FK: history outlives a deleted namespace); utf8mb4_bin like the source column',
  `k` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'shared_values.k; NULL = a namespace event (ns_create / ns_update / ns_delete)',
  `op` enum('ns_create','ns_update','ns_delete','create','update','delete') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'what the write did. App-written only (relaxed sql_mode would store an unknown value as an empty string)',
  `old_v` mediumtext COLLATE utf8mb4_general_ci COMMENT 'before: the value (update / delete), or the namespace rules as JSON (ns_update; ns_delete adds key_count). NULL for a create. UNTRUSTED staff-written text',
  `new_v` mediumtext COLLATE utf8mb4_general_ci COMMENT 'after: the value (create / update), or the namespace rules as JSON (ns_create / ns_update). NULL for a delete. UNTRUSTED staff-written text',
  `old_rev` int unsigned DEFAULT NULL COMMENT 'shared_values.rev before the write (update / delete); NULL otherwise',
  `new_rev` int unsigned DEFAULT NULL COMMENT 'shared_values.rev after the write (create = 1 / update); NULL otherwise',
  `changed_by` tinyint NOT NULL COMMENT 'users.user who wrote it, stamped by the server from the JWT (a live View-as: the target user)',
  `changed_act` tinyint DEFAULT NULL COMMENT 'users.user of the human behind a live View-as session; NULL otherwise',
  `changed_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Shared values write history (routes/api.shared.js _history; the Shared values admin page): one row per successful write, in its transaction. UNTRUSTED staff-written text — render with textContent. No retention yet (ref/plans.md).';

-- --------------------------------------------------------

--
-- Table structure for table `signing_request_events`
--

DROP TABLE IF EXISTS `signing_request_events`;
CREATE TABLE `signing_request_events` (
  `id` int unsigned NOT NULL,
  `signing_request_id` int unsigned NOT NULL,
  `event` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'created/sent/delivered/viewed/signed/declined/bounced/reminded/recalled/expired/satisfied_external/...',
  `recipient_email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `payload` json DEFAULT NULL,
  `occurred_at` datetime NOT NULL COMMENT 'provider-reported time; NO default on purpose, so a missing one is visible',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'our ingest time'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `signing_request_sources`
--

DROP TABLE IF EXISTS `signing_request_sources`;
CREATE TABLE `signing_request_sources` (
  `signing_request_id` int unsigned NOT NULL,
  `pdf` longblob NOT NULL,
  `size` int unsigned NOT NULL COMMENT 'byte length of pdf',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `signing_requests`
--

DROP TABLE IF EXISTS `signing_requests`;
CREATE TABLE `signing_requests` (
  `id` int unsigned NOT NULL,
  `provider` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'e.g. zoho_sign',
  `provider_id` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'provider-side request id; NULL until sent',
  `linkable_type` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'case | contact',
  `linkable_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'cases.case_id (string) OR contacts.contact_id (int as string)',
  `kind` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'retainer_prepetition | retainer_postpetition | schedules | other',
  `status` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'draft' COMMENT 'draft/sent/viewed/signed/declined/expired/recalled/bounced/satisfied_external',
  `document_name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'debtor-visible, human-friendly',
  `tracking_id` varchar(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'YC-{linkable_id}-{kind}-{suffix}; opaque, do not parse',
  `recipients` json NOT NULL COMMENT '[{name,email,order,status,signed_at,ip}]',
  `placement_json` json DEFAULT NULL,
  `template_id` int unsigned DEFAULT NULL COMMENT 'contract_templates.id',
  `seq_instance_id` bigint unsigned DEFAULT NULL COMMENT 'sequence_enrollments.id — for reminder cancellation',
  `completion_targets` json DEFAULT NULL,
  `signed_pdf_path` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Dropbox path; convention defined in slice 1C',
  `cert_pdf_path` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `sent_at` datetime DEFAULT NULL,
  `completed_at` datetime DEFAULT NULL COMMENT 'stamped on terminal SUCCESS only (signed, satisfied_external)',
  `expires_at` datetime DEFAULT NULL,
  `raw_payload` json DEFAULT NULL COMMENT 'last provider payload seen',
  `created_by` int unsigned NOT NULL DEFAULT '0' COMMENT 'users.user; 0 = system/automations',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `streak_boards`
--

DROP TABLE IF EXISTS `streak_boards`;
CREATE TABLE `streak_boards` (
  `id` int unsigned NOT NULL,
  `slug` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'url key: /streak?b=<slug>',
  `title` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `tz` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'America/Detroit' COMMENT 'IANA tz that defines when a day rolls over',
  `members` json NOT NULL COMMENT '[{"u":"fred","name":"Fred","h":"<bcrypt>"}]',
  `archived` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `streak_checkins`
--

DROP TABLE IF EXISTS `streak_checkins`;
CREATE TABLE `streak_checkins` (
  `id` int unsigned NOT NULL,
  `board_id` int unsigned NOT NULL,
  `username` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'matches streak_boards.members[].u — deliberately not an FK',
  `checkin_date` date NOT NULL COMMENT 'the day being credited (board-local)',
  `logged_date` date NOT NULL COMMENT 'board-local day the row was actually created; logged_date > checkin_date === ticked late',
  `note` varchar(280) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'audit only — no logic reads this'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `streak_messages`
--

DROP TABLE IF EXISTS `streak_messages`;
CREATE TABLE `streak_messages` (
  `id` int unsigned NOT NULL,
  `board_id` int unsigned NOT NULL,
  `username` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'matches streak_boards.members[].u — deliberately not an FK',
  `body` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC-backed; always read via UNIX_TIMESTAMP()'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `system_alerts`
--

DROP TABLE IF EXISTS `system_alerts`;
CREATE TABLE `system_alerts` (
  `id` bigint unsigned NOT NULL,
  `source` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `kind` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `group_key` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `severity` enum('info','warning','error','critical') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'error',
  `title` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `context` json DEFAULT NULL,
  `ref_table` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `ref_id` bigint DEFAULT NULL,
  `dedup_key` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `digested_at` datetime DEFAULT NULL,
  `resolved_at` datetime DEFAULT NULL,
  `acked_at` datetime DEFAULT NULL,
  `acked_by` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `sent_to_operator_at` datetime DEFAULT NULL COMMENT 'when this alert (its title, message and context) was sent to the platform operator (UTC). Two ways, told apart by sent_to_operator_by: a superuser of this firm sent it, by their own act on the System Alerts page (POST /admin/system-alerts/:id/send-to-operator); or the alert sweep sent it automatically, because this firm''s setting alert_auto_send_to_operator is on (error and critical alerts only). Set once, after the operator''s mail service accepted the notice or stored it to go out when the operator reopens; an alert is sent at most once, by either way. NULL: never sent',
  `sent_to_operator_by` int DEFAULT NULL COMMENT 'who sent the alert to the platform operator. A superuser''s own act: their users.user, the signed-in caller''s own id, never a value from a request. The automatic sweep (the firm''s setting alert_auto_send_to_operator is on): NULL, with sent_to_operator_at set. No foreign key. NULL with sent_to_operator_at NULL: never sent'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `tasks`
--

DROP TABLE IF EXISTS `tasks`;
CREATE TABLE `tasks` (
  `task_id` int unsigned NOT NULL,
  `task_status` enum('Pending','Due Today','Overdue','Completed','Canceled','Deleted') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'Pending',
  `task_from` tinyint unsigned NOT NULL,
  `task_to` tinyint unsigned NOT NULL,
  `task_date` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `task_start` date DEFAULT NULL,
  `task_due` date DEFAULT NULL,
  `task_link` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `task_link_type` enum('contact','case','appt','bill','event','email') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'What task_link_id names: contact (contacts.contact_id), case (cases.case_id), appt, bill, event, or — comms-polish-2 C2, 2026-11-16 — email (mail_messages.id, the Comms hub''s stored message; the tasks page opens Comms at it). App-validated too (taskService TASK_LINK_TYPES): relaxed sql_mode would store '''' for an unknown value',
  `task_link_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `task_origin_type` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'What the task was made FROM in Comms (task_origin_id names it): email or phone. NULL = not made from a message. Separate from task_link_type / task_link_id, which say what the task is about and can be changed; this pair is written once, at the INSERT. App-validated (services/taskOriginService.js)',
  `task_origin_id` bigint unsigned DEFAULT NULL COMMENT 'email: mail_messages.id. phone: phone_event_log.id of the newest text or call the conversation showed when the task was made; the conversation is that row''s line_number and other_party. No FK: the message may be pruned, and the task stays',
  `task_title` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `task_desc` varchar(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `task_notification` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'notify task assigner upon completion?',
  `task_source` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `task_session_key_id` int DEFAULT NULL COMMENT 'Session-key tasks (access-control D3): NULL = not created by a session key; else readonly_api_keys.id of the tasks.own key that created it and alone may manage it via /api/key-tasks. Ownership lives HERE, never in task_source (free text). No FK: hot table; key ids are never reused.',
  `task_mcp_grant_id` int DEFAULT NULL COMMENT 'AI-connection tasks (MCP OAuth P1d): NULL = not created through an AI connection; else mcp_grants.id of the connection it was created through. The person that connection acts as (mcp_grants.user_id) alone may manage it through the task tools of a connection. Ownership lives HERE, never in task_source (free text). Written once, at the INSERT; no route changes it. No FK: hot table; grant ids are never reused.',
  `task_dedupe_key` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `task_last_update` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `task_due_job_id` bigint DEFAULT NULL,
  `task_start_job_id` bigint DEFAULT NULL,
  `task_action_token` char(22) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'one-click action bearer (/t/<t>); 22-char base62 via lib/token, legacy base64url; _bin: case-sensitive'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `tasks`
--
DELIMITER $$
CREATE TRIGGER `before_insert_tasks` BEFORE INSERT ON `tasks` FOR EACH ROW BEGIN
    IF NEW.task_due = '1000-01-01' THEN
        SET NEW.task_due = NULL;
    END IF;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `before_update_tasks` BEFORE UPDATE ON `tasks` FOR EACH ROW BEGIN
    IF NEW.task_due = '1000-01-01' THEN
        SET NEW.task_due = NULL;
    END IF;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `temp_contacts`
--

DROP TABLE IF EXISTS `temp_contacts`;
CREATE TABLE `temp_contacts` (
  `tc_id` int NOT NULL,
  `tc_fname` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `tc_lname` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `tc_phone` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `tc_email` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `temp_seq`
--

DROP TABLE IF EXISTS `temp_seq`;
CREATE TABLE `temp_seq` (
  `seq_id` int unsigned NOT NULL,
  `seq_type` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_status` enum('active','aborted','resolved','complete') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_next_step` tinyint NOT NULL,
  `seq_link` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `seq_client` int unsigned NOT NULL,
  `seq_start_date` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `test`
--

DROP TABLE IF EXISTS `test`;
CREATE TABLE `test` (
  `id` int NOT NULL,
  `name` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `age` int DEFAULT NULL,
  `email` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `json` json NOT NULL,
  `fname` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `mname` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `lname` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `test` int NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Triggers for table `test`
--
DELIMITER $$
CREATE TRIGGER `parse_contact_name_trigger` BEFORE INSERT ON `test` FOR EACH ROW BEGIN
    DECLARE suffixes VARCHAR(255);
    DECLARE parts VARCHAR(255);
    DECLARE firstName VARCHAR(255);
    DECLARE middleName VARCHAR(255);
    DECLARE lastName VARCHAR(255);

    SET suffixes = 'jr,sr,i,ii,iii,iv,v,vi,vii,viii,ix,x';
    SET parts = NEW.name;
    SET firstName = SUBSTRING_INDEX(parts, ' ', 1);
    SET middleName = '';
    SET lastName = '';

    IF CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) >= 1 THEN
        IF FIND_IN_SET(SUBSTRING_INDEX(parts, ' ', -1), REPLACE(suffixes, ',', '')) AND CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) >= 2 THEN
            SET lastName = CONCAT(SUBSTRING_INDEX(parts, ' ', -2), ' ', SUBSTRING_INDEX(parts, ' ', -1));
            SET middleName = TRIM(BOTH ' ' FROM REPLACE(SUBSTRING_INDEX(parts, 2, CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) - 2), ' ', ','));
        ELSE
            SET lastName = SUBSTRING_INDEX(parts, ' ', -1);
            SET middleName = TRIM(BOTH ' ' FROM REPLACE(SUBSTRING_INDEX(parts, 2, CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) - 1), ' ', ','));
        END IF;
    END IF;

    SET NEW.fname = firstName;
    SET NEW.mname = middleName;
    SET NEW.lname = lastName;
END
$$
DELIMITER ;
DELIMITER $$
CREATE TRIGGER `parse_contact_name_update_trigger` BEFORE UPDATE ON `test` FOR EACH ROW BEGIN
    DECLARE suffixes VARCHAR(255);
    DECLARE parts VARCHAR(255);
    DECLARE firstName VARCHAR(255);
    DECLARE middleName VARCHAR(255);
    DECLARE lastName VARCHAR(255);

    SET suffixes = 'jr,sr,i,ii,iii,iv,v,vi,vii,viii,ix,x';
    SET parts = NEW.name;
    SET firstName = SUBSTRING_INDEX(parts, ' ', 1);
    SET middleName = '';
    SET lastName = '';

    IF CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) >= 1 THEN
        IF FIND_IN_SET(SUBSTRING_INDEX(parts, ' ', -1), REPLACE(suffixes, ',', '')) AND CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) >= 2 THEN
            SET lastName = CONCAT(SUBSTRING_INDEX(parts, ' ', -3), ' ', SUBSTRING_INDEX(parts, ' ', -2), ' ', SUBSTRING_INDEX(parts, ' ', -1));
            SET middleName = TRIM(BOTH ' ' FROM REPLACE(SUBSTRING_INDEX(parts, 2, CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) - 3), ' ', ','));
        ELSE
            SET lastName = SUBSTRING_INDEX(parts, ' ', -1);
            SET middleName = TRIM(BOTH ' ' FROM REPLACE(SUBSTRING_INDEX(parts, 2, CHAR_LENGTH(parts) - CHAR_LENGTH(REPLACE(parts, ' ', '')) - 1), ' ', ','));
        END IF;
    END IF;

    SET NEW.fname = firstName;
    SET NEW.mname = middleName;
    SET NEW.lname = lastName;
END
$$
DELIMITER ;

-- --------------------------------------------------------

--
-- Table structure for table `tool_versions`
--

DROP TABLE IF EXISTS `tool_versions`;
CREATE TABLE `tool_versions` (
  `id` int NOT NULL,
  `tool_id` int NOT NULL,
  `html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `saved_by` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `saved_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `tools`
--

DROP TABLE IF EXISTS `tools`;
CREATE TABLE `tools` (
  `id` int NOT NULL,
  `tool_key` varchar(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `title` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `status` enum('draft','live') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'draft',
  `visible_to` json DEFAULT NULL COMMENT 'who the tool lists for in the tool picker (GET /api/ui-config/pickers, My buttons). NULL = everyone; a JSON array of users.roles members = those roles; [] = no role. Holders of firm.settings (admin, IT, su) always see every tool. An ALLOW-list: a role nobody ticked never sees it. Picker visibility only, never security: GET /tool/<key> is public and a button already made keeps working. Written by routes/api.tools.js validatePayload',
  `html` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `updated_by` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `trigger_execution_rules`
--

DROP TABLE IF EXISTS `trigger_execution_rules`;
CREATE TABLE `trigger_execution_rules` (
  `id` bigint unsigned NOT NULL,
  `execution_id` bigint unsigned NOT NULL,
  `rule_id` int unsigned NOT NULL,
  `rule_name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `action_count` int NOT NULL DEFAULT '0',
  `failed_count` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `trigger_executions`
--

DROP TABLE IF EXISTS `trigger_executions`;
CREATE TABLE `trigger_executions` (
  `id` bigint unsigned NOT NULL,
  `event_type` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `contact_id` int DEFAULT NULL,
  `case_id` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `depth` tinyint NOT NULL DEFAULT '0',
  `status` enum('matched','partial','no_match','no_rules','depth_capped','error') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `rules_matched` int NOT NULL DEFAULT '0',
  `outcomes` json DEFAULT NULL,
  `envelope` json DEFAULT NULL,
  `error` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `trigger_rule_actions`
--

DROP TABLE IF EXISTS `trigger_rule_actions`;
CREATE TABLE `trigger_rule_actions` (
  `id` int unsigned NOT NULL,
  `rule_id` int unsigned NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `position` int NOT NULL DEFAULT '0',
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `action_type` enum('workflow','sequence','internal_function','http','hook') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `config` json NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `trigger_rules`
--

DROP TABLE IF EXISTS `trigger_rules`;
CREATE TABLE `trigger_rules` (
  `id` int unsigned NOT NULL,
  `event_type` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `position` int NOT NULL DEFAULT '0',
  `min_interval_s` int NOT NULL DEFAULT '0',
  `match_mode` enum('conditions','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'conditions',
  `match_config` json DEFAULT NULL,
  `transform_mode` enum('passthrough','mapper','code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'passthrough',
  `transform_config` json DEFAULT NULL,
  `match_count` int NOT NULL DEFAULT '0',
  `last_matched_at` datetime DEFAULT NULL,
  `last_modified_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `error_count` int NOT NULL DEFAULT '0',
  `last_error_at` datetime DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `ui_config`
--

DROP TABLE IF EXISTS `ui_config`;
CREATE TABLE `ui_config` (
  `id` int unsigned NOT NULL,
  `scope` enum('system','firm','user') COLLATE utf8mb4_general_ci NOT NULL COMMENT 'firm = everyone (user_id 0); user = one user (user_id = users.user); system RESERVED (refused at write - the platform tier is code). sql_mode is relaxed here: an invalid value is stored as empty string with a warning, NOT rejected - the app layer (lib/uiConfigShape.js) is the only real validator',
  `user_id` tinyint NOT NULL DEFAULT '0' COMMENT 'users.user (signed tinyint, FK by convention) for scope user; sentinel 0 for scope firm. NOT NULL is load-bearing: MySQL unique indexes never collide on NULL, so a nullable user_id would allow duplicate firm rows',
  `role` varchar(20) COLLATE utf8mb4_general_ci NOT NULL DEFAULT '' COMMENT 'RESERVED: empty string only until a role model lands (writes refuse anything else). NOT NULL sentinel is load-bearing for uq_ui_config_scope, same reason as user_id',
  `config_key` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'app-validated per scope (lib/uiConfigShape.js CONFIG_KEYS): firm registry_overrides, layout | user layout, shortcuts, items, prefs',
  `config` json NOT NULL COMMENT 'the normalized document lib/uiConfigShape.js returned. MySQL re-orders object keys on write - compare key-order-insensitively',
  `updated_by` tinyint DEFAULT NULL COMMENT 'users.user of the last writer (staff JWT only)',
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='ui-custom config documents (PLAN §6): the firm launcher overlay + per-user layers (layout, shortcuts, own buttons, theme prefs), delivered by /api/firm-data ui and GET /api/ui-config, written by PUT /api/ui-config. Firm writes are versioned in ui_config_versions; user writes are not.';

-- --------------------------------------------------------

--
-- Table structure for table `ui_config_versions`
--

DROP TABLE IF EXISTS `ui_config_versions`;
CREATE TABLE `ui_config_versions` (
  `id` int unsigned NOT NULL,
  `ui_config_id` int unsigned NOT NULL COMMENT 'ui_config.id (FK, ON DELETE CASCADE)',
  `config_key` varchar(50) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'copy of ui_config.config_key at save time',
  `config` json NOT NULL COMMENT 'the NEW document saved - the newest row equals ui_config.config (routes/api.tools.js versioning convention); no row when a save left the document unchanged',
  `saved_by` tinyint DEFAULT NULL COMMENT 'users.user of the writer',
  `saved_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Save history of FIRM-scope ui_config rows: one row per firm save that changed the document, holding the new document. User scope is not versioned (PLAN §6).';

-- --------------------------------------------------------

--
-- Table structure for table `user_availability`
--

DROP TABLE IF EXISTS `user_availability`;
CREATE TABLE `user_availability` (
  `id` int unsigned NOT NULL,
  `user` tinyint NOT NULL,
  `weekday` tinyint NOT NULL,
  `start_time` time NOT NULL,
  `end_time` time NOT NULL,
  `valid_from` date DEFAULT NULL,
  `valid_to` date DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `user_recovery_pending`
--

DROP TABLE IF EXISTS `user_recovery_pending`;
CREATE TABLE `user_recovery_pending` (
  `user` tinyint NOT NULL COMMENT 'users.user - whose request this is. One live request per person: a new one replaces it',
  `address` varchar(254) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'The address asked for: one plain address, lower-cased, judged outside firm mail when asked for and again when confirmed',
  `code_hash` char(64) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'SHA-256 of the mailed code (bound to the user id); the code itself is never stored',
  `tries` tinyint unsigned NOT NULL DEFAULT '0' COMMENT 'Codes tried against this request; at 5 it is dead (counted before the code is compared)',
  `expires_at` datetime NOT NULL COMMENT 'UTC. The code works until then (60 minutes from the request)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC. When the request was last made'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='A recovery address asked for and not yet confirmed (routes/auth.recovery.js). Only that route acts on it: until the code is entered, users.recovery_email is unchanged. The row is deleted when confirmed, withdrawn or replaced';

-- --------------------------------------------------------

--
-- Table structure for table `user_secrets`
--

DROP TABLE IF EXISTS `user_secrets`;
CREATE TABLE `user_secrets` (
  `user` tinyint NOT NULL COMMENT 'users.user - whose credentials these are',
  `password_hash` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'bcrypt hash of the password; NULL = none set, cannot sign in. Compared by bcrypt, never by SQL (the collation ignores case)',
  `reset_token` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'password-reset bearer; 22-char base62 via lib/token, legacy 64-hex; _bin: case-sensitive. NULL = no link outstanding',
  `reset_expires` datetime DEFAULT NULL COMMENT 'UTC. The reset link works until then'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Staff credentials, kept apart from the staff directory (users). One row per users.user, written only through lib/userSecrets.js. No read-only or report account is to be granted it; the read-only endpoint refuses its name (lib/sqlGuard.js SECRET_TABLES)';

-- --------------------------------------------------------

--
-- Table structure for table `users`
--

DROP TABLE IF EXISTS `users`;
CREATE TABLE `users` (
  `username` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `user_type` tinyint(1) NOT NULL DEFAULT '1',
  `user_real_name` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_name` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `user_fname` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `user_lname` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `user_initials` varchar(3) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `user_auth` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `user` tinyint NOT NULL,
  `email` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `recovery_email` varchar(254) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Where this person''s forgotten-password link is mailed when set (lib/resetAddress.js); NULL = it goes to email. One plain address, lower-cased. Refused at write time when YisraCase itself reads it (a firm domain or a mailbox domain) - app-validated, not re-checked later. Written only by POST /api/auth/recovery-email, with the person''s own password. Not a contact address: besides the reset link, only the notice that it was changed or removed is sent here',
  `default_phone` char(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `default_email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `phone` char(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `allow_sms` tinyint(1) NOT NULL DEFAULT '0',
  `ringcentral` tinyint(1) NOT NULL,
  `task_remind_freq` set('Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `password_version` int unsigned NOT NULL DEFAULT '0' COMMENT 'Which password this person has: 0 until it first changes after the column was added (2026-12-24), +1 with every new password (a change, an emailed reset, an admin set) and when disabling an account clears it - in the SAME transaction that writes user_secrets.password_hash, by lib/userSecrets.js alone, this row locked first. Sign-in and the superuser step-up read it together with the hash, in one statement, and carry it in their token (pwv); the AI-app consent approves only when the token''s equals this, read under a share lock. A counter, not a time: a sign-in racing a change is signed after it. Never shown to staff (USER_STRIP)',
  `does_appts` tinyint(1) NOT NULL DEFAULT '0',
  `freebusy_calendar_ids` json DEFAULT NULL,
  `user_gcal_id` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'provider secondary calendar id (firm Google account)',
  `roles` set('it','admin','staff','attorney','automation','form_dev','su') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT '',
  `followup_digest_on` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Follow-ups F3: 1 = this person gets the daily follow-ups digest (My Settings), 0 = not. Default 0: nobody gets it until they turn it on',
  `followup_digest_days` set('Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Follow-ups F3: the office-time weekdays the digest goes out. NULL = app_settings followup_digest_default_days; '''' = no day. A day the office is closed (calendarService) is always skipped',
  `followup_digest_time` time DEFAULT NULL COMMENT 'Follow-ups F3: the office-local (FIRM_TIMEZONE) time of day the digest goes out, on the 5-minute grid, 00:00-23:50 (app-validated: the tick runs every 5 minutes). NULL = app_settings followup_digest_default_time',
  `task_email_mode` varchar(10) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'lib/taskEmailMode: NULL or ''all'' = every task email and text; ''digest'' = for tasks from Automations (task_from 0) no assignment email/text and no due-day or start-day reminder, only the daily task summary (task_remind_freq days). Tasks a person gives always notify; a transfer email always goes. App-validated; read at send time',
  `user_title` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'lib/staffName: Mr., Mrs., Ms., Rabbi… as typed, with its period. NULL = none set',
  `user_pname` varchar(50) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'lib/staffName: preferred name, used when user_name_style is ''preferred''. NULL = none; read through lib/staffName, which falls back to the first name',
  `user_name_style` varchar(10) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'lib/staffName: how the system greets this person. NULL or ''first'' = first name; ''preferred'' = user_pname; ''formal'' = title + last name. App-validated',
  `ai_as_staff` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'AI users (lib/userKind.js): the "show as staff" switch of an AI user. 1 = this AI user is offered wherever staff are picked (task assignees, staff lists), so the firm may give it tasks; 0 = it is not. Means nothing unless user_type = 2: on a person or the automations user it is 0 and is never read. App-validated: only routes/admin.users.js writes it, and only on an AI user',
  CONSTRAINT `chk_does_appts_requires_phone` CHECK (((`does_appts` = 0) or (`default_phone` is not null)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `video_slug_aliases`
--

DROP TABLE IF EXISTS `video_slug_aliases`;
CREATE TABLE `video_slug_aliases` (
  `slug` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `video_id` int NOT NULL,
  `archived_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `video_views`
--

DROP TABLE IF EXISTS `video_views`;
CREATE TABLE `video_views` (
  `id` bigint NOT NULL,
  `video_id` int NOT NULL,
  `contact_id` int DEFAULT NULL,
  `case_id` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `ip_hash` char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `user_agent` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `opened_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `played_at` timestamp NULL DEFAULT NULL,
  `watch_seconds` int NOT NULL DEFAULT '0' COMMENT 'seconds really played since 2026-11-01; before that the furthest position reached, so dragging the bar counted',
  `completion_pct` tinyint NOT NULL DEFAULT '0',
  `cta_clicks` json DEFAULT NULL,
  `track_token` char(22) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'bearer for the public track + cta-click POSTs, rendered into the page that opened the view; ids are sequential; NULL on views before 2026-11-01; _bin: case-sensitive',
  `completed_at` timestamp NULL DEFAULT NULL COMMENT 'first time at least 90% really played (videoService.COMPLETE_PCT), claimed once by conditional UPDATE; before 2026-11-01 backfilled from completion_pct=100, which only meant the player reached the end',
  `excluded_at` timestamp NULL DEFAULT NULL COMMENT 'staff excluded this view from stats (test view, scanner); NULL = counted; reversible, never a delete',
  `excluded_by` int DEFAULT NULL COMMENT 'users.user who excluded it',
  `contact_verified` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = contact_id came from a ?ct= token; 0 = a ?c= integer anyone can type, no contact, or a view from before this column. Only 1 may fire video.* events'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `videos`
--

DROP TABLE IF EXISTS `videos`;
CREATE TABLE `videos` (
  `id` int NOT NULL,
  `slug` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `title` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `gcs_video_url` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `gcs_poster_url` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `gcs_gif_url` varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `duration_seconds` int DEFAULT NULL,
  `tags` json DEFAULT NULL,
  `related_video_ids` json DEFAULT NULL,
  `actions` json DEFAULT NULL,
  `access_level` enum('public','contact_only') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public',
  `is_published` tinyint(1) NOT NULL DEFAULT '0',
  `view_count` int NOT NULL DEFAULT '0',
  `analytics_reset_at` timestamp NULL DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `workflow_execution_steps`
--

DROP TABLE IF EXISTS `workflow_execution_steps`;
CREATE TABLE `workflow_execution_steps` (
  `id` bigint NOT NULL,
  `workflow_execution_id` bigint NOT NULL,
  `step_number` int NOT NULL,
  `step_id` int NOT NULL,
  `status` enum('success','failed','skipped','delayed') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `output_data` json DEFAULT NULL,
  `resolved_config` json DEFAULT NULL,
  `error_message` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `attempts` int DEFAULT '0',
  `duration_ms` int DEFAULT '0',
  `executed_at` datetime DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `workflow_executions`
--

DROP TABLE IF EXISTS `workflow_executions`;
CREATE TABLE `workflow_executions` (
  `id` bigint NOT NULL,
  `workflow_id` int NOT NULL,
  `contact_id` int DEFAULT NULL,
  `case_id` varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'cases.case_id (FK by convention) this run is about; NULL = none. Stamped when the run is created (explicit, else init_data[workflows.default_case_id_from]) and never changed. Lists the run on the case page; with appt_id it decides the brand and person behind {{firm.*}}, {{brand.*}} and {{staff.*}} in the run''s steps',
  `appt_id` int DEFAULT NULL COMMENT 'appts.appt_id (FK by convention) this run is about; NULL = none. Stamped when the run is created (explicit, else init_data[workflows.default_appt_id_from]) and never changed. An appointment decides the brand and person of the run''s steps ahead of case_id',
  `status` enum('pending','active','processing','delayed','completed','completed_with_errors','failed','cancelled','held') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'pending',
  `init_data` json DEFAULT NULL,
  `variables` json DEFAULT NULL,
  `current_step_number` int DEFAULT '1',
  `steps_executed_count` int DEFAULT '0',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `completed_at` datetime DEFAULT NULL,
  `cancel_reason` varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `workflow_version` int NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `workflow_steps`
--

DROP TABLE IF EXISTS `workflow_steps`;
CREATE TABLE `workflow_steps` (
  `id` int NOT NULL,
  `workflow_id` int NOT NULL,
  `step_number` int NOT NULL,
  `type` enum('webhook','internal_function','custom_code') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `label` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `note` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `config` json NOT NULL,
  `error_policy` json DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `version` int NOT NULL DEFAULT '0'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `workflow_versions`
--

DROP TABLE IF EXISTS `workflow_versions`;
CREATE TABLE `workflow_versions` (
  `workflow_id` int NOT NULL,
  `version` int NOT NULL,
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `test_input` json DEFAULT NULL,
  `published_at` datetime DEFAULT NULL,
  `published_by` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `retired_at` datetime DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Table structure for table `workflows`
--

DROP TABLE IF EXISTS `workflows`;
CREATE TABLE `workflows` (
  `id` int NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  `description` text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `default_contact_id_from` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  `default_case_id_from` varchar(100) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'init_data key holding the case id of a new run (→ workflow_executions.case_id); NULL = runs are tied to no case. Same convention as default_contact_id_from',
  `default_appt_id_from` varchar(100) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'init_data key holding the appointment id of a new run (→ workflow_executions.appt_id); NULL = runs are tied to no appointment. Same convention as default_contact_id_from',
  `test_input` json DEFAULT NULL,
  `capture_mode` enum('off','capturing','intercept') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'off',
  `captured_input` json DEFAULT NULL,
  `captured_at` datetime DEFAULT NULL,
  `current_version` int NOT NULL DEFAULT '0',
  `draft_version` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- --------------------------------------------------------

--
-- Structure for view `ai_spend`
--

DROP VIEW IF EXISTS `ai_spend`;
CREATE SQL SECURITY INVOKER VIEW `ai_spend` AS select `ai_calls`.`id` AS `id`,`ai_calls`.`created_at` AS `created_at`,`ai_calls`.`prompt_key` AS `prompt_key`,`ai_calls`.`prompt_version` AS `prompt_version`,`ai_calls`.`model` AS `model`,`ai_calls`.`mode` AS `mode`,`ai_calls`.`output_type` AS `output_type`,`ai_calls`.`consumer_ref` AS `consumer_ref`,`ai_calls`.`status` AS `status`,`ai_calls`.`input_tokens` AS `input_tokens`,`ai_calls`.`output_tokens` AS `output_tokens`,`ai_calls`.`cost_cents` AS `cost_cents`,`ai_calls`.`latency_ms` AS `latency_ms` from `ai_calls`;

--
-- Indexes for dumped tables
--

--
-- Indexes for table `admin_audit_log`
--
ALTER TABLE `admin_audit_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_admin_audit_tool` (`tool`,`created_at`),
  ADD KEY `idx_admin_audit_user` (`user_id`,`created_at`),
  ADD KEY `idx_admin_audit_status` (`status`,`created_at`);

--
-- Indexes for table `admin_saved_queries`
--
ALTER TABLE `admin_saved_queries`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_admin_saved_queries_user` (`user_id`,`name`);

--
-- Indexes for table `ai_calls`
--
ALTER TABLE `ai_calls`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ai_calls_consumer_ref` (`consumer_ref`),
  ADD KEY `idx_ai_calls_created_at` (`created_at`);

--
-- Indexes for table `ai_change_log`
--
ALTER TABLE `ai_change_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ai_change_log_source_message_id` (`source_message_id`),
  ADD KEY `idx_ai_change_log_entity` (`entity_type`,`entity_id`);

--
-- Indexes for table `ai_match_sets`
--
ALTER TABLE `ai_match_sets`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_set_key` (`set_key`);

--
-- Indexes for table `ai_match_types`
--
ALTER TABLE `ai_match_types`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_set_type` (`set_id`,`type_key`),
  ADD KEY `idx_set_disposition` (`set_id`,`disposition`);

--
-- Indexes for table `alert_state`
--
ALTER TABLE `alert_state`
  ADD PRIMARY KEY (`group_key`);

--
-- Indexes for table `api_keys`
--
ALTER TABLE `api_keys`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_api_keys_hash` (`key_hash`);

--
-- Indexes for table `api_saved_requests`
--
ALTER TABLE `api_saved_requests`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_api_saved_requests_sort` (`sort_order`,`name`);

--
-- Indexes for table `app_settings`
--
ALTER TABLE `app_settings`
  ADD PRIMARY KEY (`key`);

--
-- Indexes for table `app_settings_versions`
--
ALTER TABLE `app_settings_versions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_app_settings_versions_key` (`setting_key`,`id`);

--
-- Indexes for table `appts`
--
ALTER TABLE `appts`
  ADD PRIMARY KEY (`appt_id`),
  ADD UNIQUE KEY `uq_appts_manage_token` (`appt_manage_token`),
  ADD KEY `lead_id` (`appt_case_id`),
  ADD KEY `date` (`appt_date`),
  ADD KEY `idx_appts_rescheduled_from` (`rescheduled_from_appt_id`),
  ADD KEY `idx_appts_type_key` (`type_key`),
  ADD KEY `idx_appts_link` (`appt_link_type`,`appt_link_id`);

--
-- Indexes for table `availability_blocks`
--
ALTER TABLE `availability_blocks`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ab_user_start` (`user`,`active`,`block_start`);

--
-- Indexes for table `billing_charges`
--
ALTER TABLE `billing_charges`
  ADD PRIMARY KEY (`charge_id`),
  ADD UNIQUE KEY `uk_billing_charges_ext` (`source`,`external_id`,`external_rev`),
  ADD KEY `ix_billing_charges_case` (`case_id`),
  ADD KEY `ix_billing_charges_payer` (`payer_contact_id`),
  ADD KEY `ix_billing_charges_invoice` (`invoice_id`),
  ADD KEY `ix_billing_charges_item` (`item_id`);

--
-- Indexes for table `billing_funds`
--
ALTER TABLE `billing_funds`
  ADD PRIMARY KEY (`fund_id`),
  ADD UNIQUE KEY `uk_billing_funds_code` (`code`);

--
-- Indexes for table `billing_invoices`
--
ALTER TABLE `billing_invoices`
  ADD PRIMARY KEY (`invoice_id`),
  ADD UNIQUE KEY `uk_billing_invoices_ext` (`source`,`external_id`,`external_rev`),
  ADD UNIQUE KEY `uk_billing_invoices_number` (`number`),
  ADD KEY `ix_billing_invoices_case` (`case_id`),
  ADD KEY `ix_billing_invoices_payer` (`payer_contact_id`);

--
-- Indexes for table `billing_items`
--
ALTER TABLE `billing_items`
  ADD PRIMARY KEY (`item_id`),
  ADD UNIQUE KEY `uk_billing_items_code` (`code`),
  ADD KEY `ix_billing_items_fund` (`default_fund_id`);

--
-- Indexes for table `billing_ledger`
--
ALTER TABLE `billing_ledger`
  ADD PRIMARY KEY (`entry_id`),
  ADD UNIQUE KEY `uk_billing_ledger_ext` (`source`,`external_id`,`external_rev`),
  ADD UNIQUE KEY `uk_billing_ledger_reverses` (`reverses_entry_id`),
  ADD UNIQUE KEY `uk_billing_ledger_posts` (`posts_charge_id`),
  ADD KEY `ix_billing_ledger_case` (`case_id`,`account`),
  ADD KEY `ix_billing_ledger_payer` (`payer_contact_id`,`account`),
  ADD KEY `ix_billing_ledger_invoice` (`invoice_id`),
  ADD KEY `ix_billing_ledger_charge` (`charge_id`),
  ADD KEY `ix_billing_ledger_payment` (`payment_id`),
  ADD KEY `ix_billing_ledger_fund` (`fund_id`),
  ADD KEY `ix_billing_ledger_group` (`group_key`);

--
-- Indexes for table `billing_payments`
--
ALTER TABLE `billing_payments`
  ADD PRIMARY KEY (`payment_id`),
  ADD UNIQUE KEY `uk_billing_payments_ext` (`source`,`external_id`,`external_rev`),
  ADD UNIQUE KEY `uk_billing_payments_idem` (`idempotency_key`),
  ADD KEY `ix_billing_payments_payer` (`payer_contact_id`),
  ADD KEY `ix_billing_payments_case` (`case_id`),
  ADD KEY `ix_billing_payments_fund` (`fund_id`),
  ADD KEY `ix_billing_payments_refunds` (`refunds_payment_id`);

--
-- Indexes for table `booking_views`
--
ALTER TABLE `booking_views`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_bv_slug` (`slug`);

--
-- Indexes for table `brands`
--
ALTER TABLE `brands`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_brands_slug` (`slug`);

--
-- Indexes for table `calendar_approaching_emitted`
--
ALTER TABLE `calendar_approaching_emitted`
  ADD PRIMARY KEY (`source`,`source_id`,`offset_days`,`item_date`);

--
-- Indexes for table `calendar_item_types`
--
ALTER TABLE `calendar_item_types`
  ADD PRIMARY KEY (`type_key`),
  ADD KEY `idx_cit_kind_active` (`kind`,`active`);

--
-- Indexes for table `calendar_type_options`
--
ALTER TABLE `calendar_type_options`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_cto_type_length` (`type_key`,`length`),
  ADD KEY `idx_cto_type_active` (`type_key`,`active`);

--
-- Indexes for table `campaign_clicks`
--
ALTER TABLE `campaign_clicks`
  ADD PRIMARY KEY (`click_id`),
  ADD UNIQUE KEY `uk_provider_event` (`provider_event_id`),
  ADD KEY `ix_campaign` (`campaign_id`);

--
-- Indexes for table `campaign_contacts`
--
ALTER TABLE `campaign_contacts`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_campaign_contact` (`campaign_id`,`contact_id`),
  ADD KEY `idx_contact_campaigns` (`contact_id`);

--
-- Indexes for table `campaign_results`
--
ALTER TABLE `campaign_results`
  ADD PRIMARY KEY (`result_id`),
  ADD UNIQUE KEY `uq_campaign_contact` (`campaign_id`,`contact_id`),
  ADD KEY `ix_provider_message_id` (`provider_message_id`);

--
-- Indexes for table `campaign_segments`
--
ALTER TABLE `campaign_segments`
  ADD PRIMARY KEY (`id`),
  ADD KEY `ix_archived_updated` (`archived`,`updated_at`);

--
-- Indexes for table `campaigns`
--
ALTER TABLE `campaigns`
  ADD PRIMARY KEY (`campaign_id`);

--
-- Indexes for table `case_relate`
--
ALTER TABLE `case_relate`
  ADD PRIMARY KEY (`case_relate_id`),
  ADD UNIQUE KEY `uc_case_relate_unique` (`case_relate_case_id`,`case_relate_client_id`,`case_relate_type`),
  ADD KEY `idx_case_relate_client` (`case_relate_client_id`,`case_relate_case_id`);

--
-- Indexes for table `case_requirement_overrides`
--
ALTER TABLE `case_requirement_overrides`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_case_reqkey` (`case_id`,`requirement_key`);

--
-- Indexes for table `case_stage_aged_emitted`
--
ALTER TABLE `case_stage_aged_emitted`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_stage_threshold` (`stage_log_id`,`threshold_days`),
  ADD KEY `idx_case` (`case_id`);

--
-- Indexes for table `case_stage_log`
--
ALTER TABLE `case_stage_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_case_time` (`case_id`,`entered_at`),
  ADD KEY `idx_stage` (`stage_id`);

--
-- Indexes for table `cases`
--
ALTER TABLE `cases`
  ADD PRIMARY KEY (`case_id`),
  ADD KEY `idx_cases_case_number` (`case_number`),
  ADD KEY `idx_cases_case_number_full` (`case_number_full`),
  ADD KEY `idx_cases_judge_contact` (`case_judge_contact_id`),
  ADD KEY `idx_cases_trustee_contact` (`case_trustee_contact_id`);

--
-- Indexes for table `casey_card_steps`
--
ALTER TABLE `casey_card_steps`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_casey_card_steps_no` (`card_id`,`step_no`);

--
-- Indexes for table `casey_cards`
--
ALTER TABLE `casey_cards`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_casey_cards_chat` (`chat_id`,`status`);

--
-- Indexes for table `casey_chats`
--
ALTER TABLE `casey_chats`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_casey_chats_user` (`user_id`,`updated_at`);

--
-- Indexes for table `casey_messages`
--
ALTER TABLE `casey_messages`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_casey_messages_seq` (`chat_id`,`seq`);

--
-- Indexes for table `casey_notes`
--
ALTER TABLE `casey_notes`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_casey_notes_scope_version` (`scope`,`version`);

--
-- Indexes for table `channel_grants`
--
ALTER TABLE `channel_grants`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_channel_grants_user_channel` (`user`,`channel_type`,`channel_id`),
  ADD KEY `idx_channel_grants_channel` (`channel_type`,`channel_id`);

--
-- Indexes for table `checkitems`
--
ALTER TABLE `checkitems`
  ADD PRIMARY KEY (`id`),
  ADD KEY `checklist_id` (`checklist_id`);

--
-- Indexes for table `checkitems1`
--
ALTER TABLE `checkitems1`
  ADD PRIMARY KEY (`checkitem_id`);

--
-- Indexes for table `checklists`
--
ALTER TABLE `checklists`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_link_kind_tag` (`link_type`,`link`,`kind`,`tag`),
  ADD KEY `idx_link` (`link_type`,`link`);

--
-- Indexes for table `checklists1`
--
ALTER TABLE `checklists1`
  ADD PRIMARY KEY (`checklist_id`);

--
-- Indexes for table `client_upload_batches`
--
ALTER TABLE `client_upload_batches`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_client_upload_batch_key` (`batch_key`),
  ADD KEY `idx_client_upload_batch_sweep` (`notified_at`,`closed_at`,`last_landed_at`);

--
-- Indexes for table `code_run_confirms`
--
ALTER TABLE `code_run_confirms`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_code_run_confirms_token` (`token_sha256`),
  ADD UNIQUE KEY `uq_code_run_confirms_run_seq` (`run_id`,`seq`);

--
-- Indexes for table `comm_consent_events`
--
ALTER TABLE `comm_consent_events`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_source_event` (`source`,`provider_event_id`),
  ADD KEY `ix_dest` (`channel`,`destination`,`occurred_at`);

--
-- Indexes for table `comm_consent_state`
--
ALTER TABLE `comm_consent_state`
  ADD PRIMARY KEY (`channel`,`destination`,`scope`);

--
-- Indexes for table `comm_tag_events`
--
ALTER TABLE `comm_tag_events`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_comm_tag_events_conv` (`kind`,`conv_key`,`id`);

--
-- Indexes for table `comm_tag_links`
--
ALTER TABLE `comm_tag_links`
  ADD PRIMARY KEY (`kind`,`conv_key`,`tag_id`);

--
-- Indexes for table `comm_tags`
--
ALTER TABLE `comm_tags`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comm_tags_name` (`name`);

--
-- Indexes for table `comm_topics`
--
ALTER TABLE `comm_topics`
  ADD PRIMARY KEY (`topic_key`);

--
-- Indexes for table `comm_unsub_tokens`
--
ALTER TABLE `comm_unsub_tokens`
  ADD PRIMARY KEY (`token`),
  ADD KEY `ix_dest` (`destination`),
  ADD KEY `ix_campaign` (`campaign_id`);

--
-- Indexes for table `comms_eval_items`
--
ALTER TABLE `comms_eval_items`
  ADD PRIMARY KEY (`media_id`);

--
-- Indexes for table `comms_eval_reviews`
--
ALTER TABLE `comms_eval_reviews`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comms_eval_reviews` (`reviewer_id`,`media_id`,`stage`),
  ADD KEY `idx_comms_eval_reviews_media` (`media_id`);

--
-- Indexes for table `comms_media`
--
ALTER TABLE `comms_media`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comms_media_source` (`source_table`,`source_id`,`kind`,`part`),
  ADD KEY `idx_comms_media_work` (`state`,`next_attempt_at`),
  ADD KEY `idx_comms_media_party` (`party`,`captured_at`),
  ADD KEY `idx_comms_media_channel` (`channel`,`channel_id`,`captured_at`);

--
-- Indexes for table `comms_no_transcribe`
--
ALTER TABLE `comms_no_transcribe`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comms_no_transcribe_phone` (`phone`);

--
-- Indexes for table `comms_redo`
--
ALTER TABLE `comms_redo`
  ADD PRIMARY KEY (`transcript_id`);

--
-- Indexes for table `comms_stt_jobs`
--
ALTER TABLE `comms_stt_jobs`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comms_stt_jobs_ref` (`vendor`,`job_ref`),
  ADD KEY `idx_comms_stt_jobs_transcript` (`transcript_id`),
  ADD KEY `idx_comms_stt_jobs_month` (`submitted_at`),
  ADD KEY `idx_comms_stt_jobs_owed` (`deleted_at`,`delete_after`);

--
-- Indexes for table `comms_summaries`
--
ALTER TABLE `comms_summaries`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comms_summaries_transcript` (`transcript_id`),
  ADD KEY `idx_comms_summaries_work` (`state`,`next_attempt_at`);

--
-- Indexes for table `comms_summary_guides`
--
ALTER TABLE `comms_summary_guides`
  ADD PRIMARY KEY (`transcript_id`);

--
-- Indexes for table `comms_transcripts`
--
ALTER TABLE `comms_transcripts`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_comms_transcripts_media` (`media_id`),
  ADD KEY `idx_comms_transcripts_event` (`phone_event_id`),
  ADD KEY `idx_comms_transcripts_work` (`state`,`next_attempt_at`),
  ADD KEY `idx_comms_transcripts_month` (`transcribed_at`),
  ADD KEY `idx_ct_updated` (`updated_at`,`id`),
  ADD FULLTEXT KEY `ft_comms_transcripts` (`full_text`,`summary_text`);

--
-- Indexes for table `contact_addresses`
--
ALTER TABLE `contact_addresses`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_one_active_primary` (`is_primary_uniq`),
  ADD KEY `idx_contact_active` (`contact_id`,`end_date`),
  ADD KEY `idx_zip` (`zip`);

--
-- Indexes for table `contact_emails`
--
ALTER TABLE `contact_emails`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_one_active_primary` (`is_primary_uniq`),
  ADD UNIQUE KEY `uk_email_active` (`email_active_uniq`),
  ADD KEY `idx_email_history` (`email`,`start_date`,`end_date`),
  ADD KEY `idx_contact_active` (`contact_id`,`end_date`);

--
-- Indexes for table `contact_phones`
--
ALTER TABLE `contact_phones`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_one_active_primary` (`is_primary_uniq`),
  ADD UNIQUE KEY `uk_phone_active` (`phone_active_uniq`),
  ADD KEY `idx_phone_history` (`phone`,`start_date`,`end_date`),
  ADD KEY `idx_contact_active` (`contact_id`,`end_date`);

--
-- Indexes for table `contact_relation_types`
--
ALTER TABLE `contact_relation_types`
  ADD PRIMARY KEY (`type_code`),
  ADD KEY `idx_active_sort` (`active`,`sort_order`);

--
-- Indexes for table `contact_relations`
--
ALTER TABLE `contact_relations`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uc_relation` (`contact_a_id`,`contact_b_id`,`type_code`),
  ADD KEY `idx_b` (`contact_b_id`),
  ADD KEY `idx_type` (`type_code`);

--
-- Indexes for table `contact_role_types`
--
ALTER TABLE `contact_role_types`
  ADD PRIMARY KEY (`role_code`);

--
-- Indexes for table `contact_roles`
--
ALTER TABLE `contact_roles`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_contact_role` (`contact_id`,`role`),
  ADD KEY `idx_role_active` (`role`,`active`);

--
-- Indexes for table `contacts`
--
ALTER TABLE `contacts`
  ADD PRIMARY KEY (`contact_id`),
  ADD UNIQUE KEY `uq_contacts_contact_token` (`contact_token`),
  ADD KEY `idx_contact_email` (`contact_email`),
  ADD KEY `idx_contacts_kind` (`contact_kind`),
  ADD FULLTEXT KEY `contact_name` (`contact_name`);

--
-- Indexes for table `contract_template_pdfs`
--
ALTER TABLE `contract_template_pdfs`
  ADD PRIMARY KEY (`template_id`);

--
-- Indexes for table `contract_templates`
--
ALTER TABLE `contract_templates`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ct_kind_active` (`kind`,`active`);

--
-- Indexes for table `court_ai_log`
--
ALTER TABLE `court_ai_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_court_ai_log_message_id` (`message_id`),
  ADD KEY `idx_court_ai_log_outcome` (`outcome`),
  ADD KEY `idx_court_ai_log_created_at` (`created_at`);

--
-- Indexes for table `court_doc_files`
--
ALTER TABLE `court_doc_files`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_court_doc_files_external` (`inbox_external_id`),
  ADD KEY `idx_court_doc_files_status` (`status`,`filed_at`),
  ADD KEY `idx_court_doc_files_key` (`docket_key`),
  ADD KEY `idx_court_doc_files_hash` (`content_hash`);

--
-- Indexes for table `court_docket_entries`
--
ALTER TABLE `court_docket_entries`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_court_docket_entries_key` (`docket_key`),
  ADD KEY `idx_court_docket_entries_case` (`case_id`);

--
-- Indexes for table `court_email_hashes`
--
ALTER TABLE `court_email_hashes`
  ADD PRIMARY KEY (`content_hash`);

--
-- Indexes for table `court_emails`
--
ALTER TABLE `court_emails`
  ADD UNIQUE KEY `subject` (`subject`);

--
-- Indexes for table `court_emails2`
--
ALTER TABLE `court_emails2`
  ADD UNIQUE KEY `subject` (`subject`);

--
-- Indexes for table `court_item_policy`
--
ALTER TABLE `court_item_policy`
  ADD PRIMARY KEY (`type_id`);

--
-- Indexes for table `credentials`
--
ALTER TABLE `credentials`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_oauth_refresh_window` (`oauth_status`,`refresh_token_expires_at`),
  ADD KEY `idx_oauth_state` (`oauth_state`);

--
-- Indexes for table `cta_executions`
--
ALTER TABLE `cta_executions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ctaexec_cta` (`cta_id`);

--
-- Indexes for table `cta_links`
--
ALTER TABLE `cta_links`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_cta_token` (`token`),
  ADD KEY `idx_cta_status_expires` (`status`,`expires_at`);

--
-- Indexes for table `decision_requests`
--
ALTER TABLE `decision_requests`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_decision_token` (`token`),
  ADD KEY `idx_decision_exec` (`workflow_execution_id`,`status`);

--
-- Indexes for table `default`
--
ALTER TABLE `default`
  ADD PRIMARY KEY (`default_id`);

--
-- Indexes for table `document_links`
--
ALTER TABLE `document_links`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_doc_target` (`document_id`,`link_type`,`link_id`),
  ADD KEY `idx_dl_target` (`link_type`,`link_id`);

--
-- Indexes for table `document_sync_roots`
--
ALTER TABLE `document_sync_roots`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `documents`
--
ALTER TABLE `documents`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_source_ext` (`source`,`external_id`),
  ADD KEY `idx_docs_path_hash` (`path_hash`),
  ADD KEY `idx_docs_type` (`doc_type`),
  ADD KEY `idx_docs_status` (`status`),
  ADD KEY `idx_docs_updated` (`updated_at`),
  ADD KEY `idx_docs_modified` (`server_modified`),
  ADD KEY `idx_docs_pending_delete` (`pending_delete_at`),
  ADD KEY `idx_docs_path_lower` (`path_lower`(191)),
  ADD FULLTEXT KEY `ft_docs` (`name`,`title`,`tags`);

--
-- Indexes for table `domain_event_queue`
--
ALTER TABLE `domain_event_queue`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_status_created` (`status`,`created_at`),
  ADD KEY `idx_created` (`created_at`);

--
-- Indexes for table `email_credentials`
--
ALTER TABLE `email_credentials`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `idx_email` (`email`),
  ADD KEY `fk_email_credentials_credential` (`credential_id`);

--
-- Indexes for table `email_designs`
--
ALTER TABLE `email_designs`
  ADD PRIMARY KEY (`id`),
  ADD KEY `ix_archived_updated` (`archived`,`updated_at`);

--
-- Indexes for table `email_ingest_executions`
--
ALTER TABLE `email_ingest_executions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_source_created` (`source_id`,`created_at`),
  ADD KEY `idx_status_created` (`status`,`created_at`),
  ADD KEY `idx_message_id` (`message_id`),
  ADD KEY `idx_action_failures` (`action_failure_count`,`created_at`),
  ADD KEY `idx_matched_rules` ((cast(json_extract(`metadata`,_utf8mb4'$.matched_rules') as unsigned array)));

--
-- Indexes for table `email_ingest_log_suppressions`
--
ALTER TABLE `email_ingest_log_suppressions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_active` (`active`);

--
-- Indexes for table `email_ingest_rule_actions`
--
ALTER TABLE `email_ingest_rule_actions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_rule_position` (`rule_id`,`position`);

--
-- Indexes for table `email_ingest_rule_changes`
--
ALTER TABLE `email_ingest_rule_changes`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_rule_changed` (`rule_id`,`changed_at`);

--
-- Indexes for table `email_ingest_rules`
--
ALTER TABLE `email_ingest_rules`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_active` (`active`);

--
-- Indexes for table `email_ingest_sources`
--
ALTER TABLE `email_ingest_sources`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `ux_name` (`name`),
  ADD UNIQUE KEY `ux_api_key` (`api_key`);

--
-- Indexes for table `email_log`
--
ALTER TABLE `email_log`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `ux_email_log_source_message` (`source`,`message_id`),
  ADD KEY `idx_email_log_message_id` (`message_id`);

--
-- Indexes for table `entitlement_denies`
--
ALTER TABLE `entitlement_denies`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_entitlement_denies_scope_item` (`scope`,`scope_ref`,`item_key`);

--
-- Indexes for table `entity_folders`
--
ALTER TABLE `entity_folders`
  ADD PRIMARY KEY (`entity_kind`,`entity_id`,`source`),
  ADD KEY `idx_entity_folders_ext` (`source`,`external_id`);

--
-- Indexes for table `events`
--
ALTER TABLE `events`
  ADD PRIMARY KEY (`event_id`),
  ADD KEY `idx_events_link` (`event_link_type`,`event_link_id`),
  ADD KEY `idx_events_date` (`event_date`),
  ADD KEY `idx_events_status_date` (`event_status`,`event_date`),
  ADD KEY `idx_events_superseded_by` (`superseded_by_event_id`),
  ADD KEY `idx_events_type_key` (`type_key`);

--
-- Indexes for table `feature_request_comments`
--
ALTER TABLE `feature_request_comments`
  ADD PRIMARY KEY (`id`),
  ADD KEY `request_id` (`request_id`),
  ADD KEY `parent_comment_id` (`parent_comment_id`);

--
-- Indexes for table `feature_request_votes`
--
ALTER TABLE `feature_request_votes`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_vote` (`request_id`,`user_id`);

--
-- Indexes for table `feature_requests`
--
ALTER TABLE `feature_requests`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `field_defs`
--
ALTER TABLE `field_defs`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_field_defs_entity_key` (`entity`,`field_key`);

--
-- Indexes for table `firm_blocks`
--
ALTER TABLE `firm_blocks`
  ADD PRIMARY KEY (`block_id`),
  ADD UNIQUE KEY `uq_fb_source_for` (`source`,`generated_for`),
  ADD KEY `idx_fb_start` (`active`,`block_start`);

--
-- Indexes for table `followup_cursors`
--
ALTER TABLE `followup_cursors`
  ADD PRIMARY KEY (`source`);

--
-- Indexes for table `followup_digests`
--
ALTER TABLE `followup_digests`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uniq_user_day` (`user_id`,`digest_date`);

--
-- Indexes for table `followup_events`
--
ALTER TABLE `followup_events`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_fe_item` (`item_id`,`at`),
  ADD KEY `idx_fe_at` (`at`);

--
-- Indexes for table `followup_items`
--
ALTER TABLE `followup_items`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_followup_open` (`open_uniq`),
  ADD KEY `idx_followup_state` (`state`,`last_inbound_at`),
  ADD KEY `idx_followup_contact` (`contact_id`),
  ADD KEY `idx_followup_case` (`case_id`);

--
-- Indexes for table `form_submissions`
--
ALTER TABLE `form_submissions`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `idx_draft_unique` (`draft_key`),
  ADD KEY `idx_form_entity` (`form_key`,`link_type`,`link_id`,`status`),
  ADD KEY `idx_updated` (`updated_at`);

--
-- Indexes for table `form_template_versions`
--
ALTER TABLE `form_template_versions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_tpl` (`template_id`,`published_at`);

--
-- Indexes for table `form_templates`
--
ALTER TABLE `form_templates`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `idx_form_key` (`form_key`);

--
-- Indexes for table `hook_delivery_logs`
--
ALTER TABLE `hook_delivery_logs`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_exec` (`execution_id`);

--
-- Indexes for table `hook_executions`
--
ALTER TABLE `hook_executions`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_hook_dedup` (`hook_id`,`dedup_key`),
  ADD KEY `idx_hook_created` (`hook_id`,`created_at`),
  ADD KEY `idx_status` (`status`);

--
-- Indexes for table `hook_targets`
--
ALTER TABLE `hook_targets`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_hook_position` (`hook_id`,`position`),
  ADD KEY `fk_hook_targets_cred` (`credential_id`);

--
-- Indexes for table `hooks`
--
ALTER TABLE `hooks`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_slug` (`slug`);

--
-- Indexes for table `host_routes`
--
ALTER TABLE `host_routes`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_host_routes_host_path` (`host`,`path`);

--
-- Indexes for table `hosts`
--
ALTER TABLE `hosts`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_hosts_hostname` (`hostname`),
  ADD KEY `idx_hosts_brand_id` (`brand_id`);

--
-- Indexes for table `image_library`
--
ALTER TABLE `image_library`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_url` (`url`(400)),
  ADD KEY `idx_il_collection` (`collection`),
  ADD KEY `idx_il_created` (`created_at`),
  ADD KEY `idx_il_deleted` (`deleted_at`);

--
-- Indexes for table `inbox_views`
--
ALTER TABLE `inbox_views`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_inbox_views_user` (`user`,`sort_order`);

--
-- Indexes for table `issue_reports`
--
ALTER TABLE `issue_reports`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_issue_reports_created` (`created_at`),
  ADD KEY `idx_issue_reports_open` (`resolved_at`,`created_at`);

--
-- Indexes for table `job_results`
--
ALTER TABLE `job_results`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_job` (`job_id`);

--
-- Indexes for table `jwt_api_audit_log`
--
ALTER TABLE `jwt_api_audit_log`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `key_renewal_requests`
--
ALTER TABLE `key_renewal_requests`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_krr_pending` (`pending_key`),
  ADD KEY `idx_krr_key` (`key_id`,`requested_at`),
  ADD KEY `idx_krr_status` (`status`,`requested_at`);

--
-- Indexes for table `legacy_route_log`
--
ALTER TABLE `legacy_route_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_route_ts` (`route`,`ts`);

--
-- Indexes for table `log`
--
ALTER TABLE `log`
  ADD PRIMARY KEY (`log_id`),
  ADD KEY `idx_log_link` (`log_link`),
  ADD KEY `idx_log_date` (`log_date`),
  ADD KEY `idx_log_type` (`log_type`),
  ADD KEY `idx_log_link_type_id` (`log_link_type`,`log_link_id`),
  ADD KEY `idx_log_about` (`log_about_type`,`log_about_id`);

--
-- Indexes for table `mail_attachment_filings`
--
ALTER TABLE `mail_attachment_filings`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_mail_attachment_part` (`mail_message_id`,`part`),
  ADD KEY `idx_mail_attachment_link` (`link_type`,`link_id`);

--
-- Indexes for table `mail_attachment_notices`
--
ALTER TABLE `mail_attachment_notices`
  ADD PRIMARY KEY (`digest_key`,`mail_message_id`),
  ADD KEY `idx_mail_attachment_notice_pending` (`digest_key`,`sender`,`notified_at`),
  ADD KEY `idx_mail_attachment_notice_digest` (`digest_key`,`digest_of`);

--
-- Indexes for table `mail_image_senders`
--
ALTER TABLE `mail_image_senders`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_mail_image_senders_user_address` (`user`,`address`);

--
-- Indexes for table `mail_messages`
--
ALTER TABLE `mail_messages`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_mail_messages_folder_uid` (`mailbox_id`,`folder`,`uid`),
  ADD KEY `idx_mail_messages_mailbox_date` (`mailbox_id`,`date`),
  ADD KEY `idx_mail_messages_message_id` (`message_id`(191)),
  ADD KEY `idx_mail_messages_thread_key` (`thread_key`(191)),
  ADD KEY `idx_mail_messages_mailbox_ingested` (`mailbox_id`,`ingested_at`),
  ADD KEY `idx_mail_messages_mailbox_provider` (`mailbox_id`,`provider_id`),
  ADD KEY `idx_mail_messages_mailbox_inbox_date` (`mailbox_id`,`in_inbox`,`date`),
  ADD FULLTEXT KEY `ft_mail_messages_text` (`subject`,`body_text`);

--
-- Indexes for table `mail_read_state`
--
ALTER TABLE `mail_read_state`
  ADD PRIMARY KEY (`user`,`message_fk`),
  ADD KEY `idx_mail_read_state_message` (`message_fk`);

--
-- Indexes for table `mail_sends`
--
ALTER TABLE `mail_sends`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_mail_sends_message_id` (`message_id`(191)),
  ADD KEY `idx_mail_sends_provider_id` (`provider_id`),
  ADD KEY `idx_mail_sends_user_sent` (`user`,`sent_at`);

--
-- Indexes for table `mailboxes`
--
ALTER TABLE `mailboxes`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_mailboxes_address` (`address`),
  ADD KEY `idx_mailboxes_send_credential` (`send_credential_id`);

--
-- Indexes for table `mcp_auth_requests`
--
ALTER TABLE `mcp_auth_requests`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_mcp_auth_requests_hash` (`request_hash`),
  ADD KEY `idx_mcp_auth_requests_expires` (`expires_at`),
  ADD KEY `idx_mcp_auth_requests_client` (`mcp_client_id`);

--
-- Indexes for table `mcp_call_log`
--
ALTER TABLE `mcp_call_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_mcp_call_log_grant` (`grant_id`,`created_at`),
  ADD KEY `idx_mcp_call_log_user` (`user_id`,`created_at`),
  ADD KEY `idx_mcp_call_log_created` (`created_at`);

--
-- Indexes for table `mcp_clients`
--
ALTER TABLE `mcp_clients`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_mcp_clients_client_id` (`client_id`);

--
-- Indexes for table `mcp_drafts`
--
ALTER TABLE `mcp_drafts`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_mcp_drafts_user` (`user_id`,`created_at`),
  ADD KEY `idx_mcp_drafts_grant` (`grant_id`,`created_at`);

--
-- Indexes for table `mcp_grant_levels`
--
ALTER TABLE `mcp_grant_levels`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_mcp_grant_levels` (`grant_id`,`level`);

--
-- Indexes for table `mcp_grants`
--
ALTER TABLE `mcp_grants`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_mcp_grants_user` (`user_id`,`revoked_at`),
  ADD KEY `idx_mcp_grants_client` (`mcp_client_id`);

--
-- Indexes for table `mcp_item_notices`
--
ALTER TABLE `mcp_item_notices`
  ADD PRIMARY KEY (`user_id`,`kind`,`item_id`);

--
-- Indexes for table `mcp_snippet_openers`
--
ALTER TABLE `mcp_snippet_openers`
  ADD PRIMARY KEY (`owner_user_id`,`opener_user_id`);

--
-- Indexes for table `mcp_snippets`
--
ALTER TABLE `mcp_snippets`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_mcp_snippets_user` (`user_id`,`created_at`),
  ADD KEY `idx_mcp_snippets_grant` (`grant_id`);

--
-- Indexes for table `mcp_tokens`
--
ALTER TABLE `mcp_tokens`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_mcp_tokens_hash` (`token_hash`),
  ADD UNIQUE KEY `uk_mcp_tokens_rotated_from` (`rotated_from`),
  ADD KEY `idx_mcp_tokens_grant` (`grant_id`,`kind`),
  ADD KEY `idx_mcp_tokens_expires` (`expires_at`);

--
-- Indexes for table `page_visit_salts`
--
ALTER TABLE `page_visit_salts`
  ADD PRIMARY KEY (`day`);

--
-- Indexes for table `page_visits`
--
ALTER TABLE `page_visits`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_page_visits_token` (`token`),
  ADD KEY `idx_page_visits_target` (`kind`,`target_id`,`visited_at`),
  ADD KEY `idx_page_visits_visited` (`visited_at`);

--
-- Indexes for table `pages`
--
ALTER TABLE `pages`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_pages_slug` (`slug`);

--
-- Indexes for table `payment_failed`
--
ALTER TABLE `payment_failed`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `phase_c_backup_20260526`
--
ALTER TABLE `phase_c_backup_20260526`
  ADD PRIMARY KEY (`log_id`);

--
-- Indexes for table `phone_event_log`
--
ALTER TABLE `phone_event_log`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `ux_phone_event_provider_ref` (`provider`,`provider_ref`),
  ADD KEY `idx_phone_event_other_party` (`other_party`),
  ADD KEY `idx_phone_event_processed_at` (`processed_at`),
  ADD KEY `idx_phone_event_delivery` (`delivery_state`,`processed_at`),
  ADD KEY `idx_phone_event_line` (`line_number`,`processed_at`);

--
-- Indexes for table `phone_ingest_executions`
--
ALTER TABLE `phone_ingest_executions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_status_created` (`status`,`created_at`),
  ADD KEY `idx_event_log` (`event_log_id`),
  ADD KEY `idx_action_failures` (`action_failure_count`,`created_at`),
  ADD KEY `idx_matched_rules` ((cast(json_extract(`metadata`,_utf8mb4'$.matched_rules') as unsigned array)));

--
-- Indexes for table `phone_ingest_rule_actions`
--
ALTER TABLE `phone_ingest_rule_actions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_rule_position` (`rule_id`,`position`);

--
-- Indexes for table `phone_ingest_rule_changes`
--
ALTER TABLE `phone_ingest_rule_changes`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_rule_changed` (`rule_id`,`changed_at`);

--
-- Indexes for table `phone_ingest_rules`
--
ALTER TABLE `phone_ingest_rules`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_active` (`active`);

--
-- Indexes for table `phone_lines`
--
ALTER TABLE `phone_lines`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_phone_number` (`phone_number`),
  ADD KEY `fk_phone_lines_credential` (`credential_id`);

--
-- Indexes for table `phone_log_suppressions`
--
ALTER TABLE `phone_log_suppressions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_active` (`active`);

--
-- Indexes for table `phone_read_state`
--
ALTER TABLE `phone_read_state`
  ADD PRIMARY KEY (`user`,`line_number`,`other_party`);

--
-- Indexes for table `pipeline_stage_requirements`
--
ALTER TABLE `pipeline_stage_requirements`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_stage_reqkey` (`stage_id`,`requirement_key`),
  ADD KEY `idx_req_stage` (`stage_id`);

--
-- Indexes for table `pipeline_stages`
--
ALTER TABLE `pipeline_stages`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_template_key` (`template_id`,`stage_key`),
  ADD KEY `idx_template_order` (`template_id`,`stage_number`);

--
-- Indexes for table `pipeline_templates`
--
ALTER TABLE `pipeline_templates`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_type_subtype` (`case_type`,`case_subtype`),
  ADD KEY `idx_role_active` (`role`,`active`);

--
-- Indexes for table `portal_access_log`
--
ALTER TABLE `portal_access_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_pal_contact` (`contact_id`,`created_at`),
  ADD KEY `idx_pal_event` (`event`);

--
-- Indexes for table `portal_cards`
--
ALTER TABLE `portal_cards`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_portal_cards_key` (`card_key`);

--
-- Indexes for table `portal_login_pins`
--
ALTER TABLE `portal_login_pins`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_pins_contact` (`contact_id`,`created_at`);

--
-- Indexes for table `query_log`
--
ALTER TABLE `query_log`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `rc_messages_log`
--
ALTER TABLE `rc_messages_log`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `rc_sms_log`
--
ALTER TABLE `rc_sms_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_created_at` (`created_at`),
  ADD KEY `idx_status` (`status`),
  ADD KEY `idx_to_number` (`to_number`),
  ADD KEY `idx_from_number` (`from_number`);

--
-- Indexes for table `readonly_api_keys`
--
ALTER TABLE `readonly_api_keys`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `key_hash` (`key_hash`),
  ADD KEY `idx_expires` (`expires_at`),
  ADD KEY `idx_created_by` (`created_by`,`created_at`),
  ADD KEY `idx_rok_parent` (`parent_key_id`,`created_at`);

--
-- Indexes for table `readonly_query_log`
--
ALTER TABLE `readonly_query_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_key_time` (`api_key_id`,`created_at`),
  ADD KEY `idx_grant_time` (`grant_id`,`created_at`);

--
-- Indexes for table `redirects`
--
ALTER TABLE `redirects`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_slug` (`slug`);

--
-- Indexes for table `report_definition_versions`
--
ALTER TABLE `report_definition_versions`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_rdv_report_version` (`report_id`,`version_no`),
  ADD KEY `idx_rdv_report` (`report_id`,`id`);

--
-- Indexes for table `report_definitions`
--
ALTER TABLE `report_definitions`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uniq_report_key` (`report_key`),
  ADD KEY `idx_active_category` (`is_active`,`category`),
  ADD KEY `idx_kind_active` (`kind`,`is_active`);

--
-- Indexes for table `report_runs`
--
ALTER TABLE `report_runs`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_report_created` (`report_id`,`created_at`),
  ADD KEY `idx_created` (`created_at`);

--
-- Indexes for table `request_idempotency`
--
ALTER TABLE `request_idempotency`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_request_idempotency_actor_scope_key` (`user_id`,`scope`,`idem_key`),
  ADD KEY `idx_request_idempotency_created` (`created_at`);

--
-- Indexes for table `ringcentral_temp`
--
ALTER TABLE `ringcentral_temp`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `rw_scratch`
--
ALTER TABLE `rw_scratch`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_ns_k` (`ns`,`k`),
  ADD KEY `idx_ns_upd` (`ns`,`updated_at`);

--
-- Indexes for table `scheduled_jobs`
--
ALTER TABLE `scheduled_jobs`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_scheduled_pending` (`status`,`scheduled_time`),
  ADD KEY `idx_seq_enrollment` (`sequence_enrollment_id`),
  ADD KEY `idx_sj_wf_exec` (`workflow_execution_id`,`type`,`status`);

--
-- Indexes for table `seq_steps`
--
ALTER TABLE `seq_steps`
  ADD PRIMARY KEY (`seq_step_id`);

--
-- Indexes for table `seq_types`
--
ALTER TABLE `seq_types`
  ADD PRIMARY KEY (`seq_type_id`);

--
-- Indexes for table `sequence_enrollments`
--
ALTER TABLE `sequence_enrollments`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_contact_status` (`contact_id`,`status`),
  ADD KEY `idx_template_status` (`template_id`,`status`),
  ADD KEY `idx_status` (`status`),
  ADD KEY `idx_appt_id_status` (`appt_id`,`status`),
  ADD KEY `idx_seq_enroll_signing_request` (`signing_request_id`);

--
-- Indexes for table `sequence_step_log`
--
ALTER TABLE `sequence_step_log`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_enrollment` (`enrollment_id`),
  ADD KEY `idx_enrollment_step` (`enrollment_id`,`step_number`);

--
-- Indexes for table `sequence_steps`
--
ALTER TABLE `sequence_steps`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_template_version_step` (`template_id`,`version`,`step_number`),
  ADD KEY `idx_template` (`template_id`);

--
-- Indexes for table `sequence_template_types`
--
ALTER TABLE `sequence_template_types`
  ADD PRIMARY KEY (`type`);

--
-- Indexes for table `sequence_template_versions`
--
ALTER TABLE `sequence_template_versions`
  ADD PRIMARY KEY (`template_id`,`version`);

--
-- Indexes for table `sequence_templates`
--
ALTER TABLE `sequence_templates`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_type` (`type`),
  ADD KEY `idx_active` (`active`);

--
-- Indexes for table `sequences`
--
ALTER TABLE `sequences`
  ADD PRIMARY KEY (`seq_id`);

--
-- Indexes for table `settings`
--
ALTER TABLE `settings`
  ADD PRIMARY KEY (`setting_id`),
  ADD UNIQUE KEY `uniq_setting_name` (`setting_name`);

--
-- Indexes for table `shared_namespaces`
--
ALTER TABLE `shared_namespaces`
  ADD PRIMARY KEY (`ns`);

--
-- Indexes for table `shared_values`
--
ALTER TABLE `shared_values`
  ADD PRIMARY KEY (`ns`,`k`);

--
-- Indexes for table `shared_values_history`
--
ALTER TABLE `shared_values_history`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_shared_values_history_ns_k_id` (`ns`,`k`,`id`),
  ADD KEY `idx_shared_values_history_ns_id` (`ns`,`id`);

--
-- Indexes for table `signing_request_events`
--
ALTER TABLE `signing_request_events`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_sre_request_occurred` (`signing_request_id`,`occurred_at`);

--
-- Indexes for table `signing_request_sources`
--
ALTER TABLE `signing_request_sources`
  ADD PRIMARY KEY (`signing_request_id`);

--
-- Indexes for table `signing_requests`
--
ALTER TABLE `signing_requests`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_sr_tracking` (`tracking_id`),
  ADD UNIQUE KEY `uq_provider` (`provider`,`provider_id`),
  ADD KEY `idx_sr_linkable` (`linkable_type`,`linkable_id`),
  ADD KEY `idx_sr_status` (`status`);

--
-- Indexes for table `streak_boards`
--
ALTER TABLE `streak_boards`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_streak_boards_slug` (`slug`);

--
-- Indexes for table `streak_checkins`
--
ALTER TABLE `streak_checkins`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_streak_checkin` (`board_id`,`username`,`checkin_date`),
  ADD KEY `idx_streak_board_date` (`board_id`,`checkin_date`);

--
-- Indexes for table `streak_messages`
--
ALTER TABLE `streak_messages`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_streak_msg_board` (`board_id`,`id`);

--
-- Indexes for table `system_alerts`
--
ALTER TABLE `system_alerts`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_sa_dedup` (`dedup_key`),
  ADD KEY `idx_sa_digested` (`digested_at`),
  ADD KEY `idx_sa_group` (`group_key`),
  ADD KEY `idx_sa_created` (`created_at`);

--
-- Indexes for table `tasks`
--
ALTER TABLE `tasks`
  ADD PRIMARY KEY (`task_id`),
  ADD UNIQUE KEY `uq_tasks_action_token` (`task_action_token`),
  ADD KEY `task_to` (`task_to`),
  ADD KEY `idx_task_link_type_id` (`task_link_type`,`task_link_id`),
  ADD KEY `idx_task_source_dedupe` (`task_source`,`task_dedupe_key`,`task_status`),
  ADD KEY `idx_tasks_session_key` (`task_session_key_id`,`task_date`),
  ADD KEY `idx_tasks_mcp_grant` (`task_mcp_grant_id`,`task_date`),
  ADD KEY `idx_tasks_origin` (`task_origin_type`,`task_origin_id`);

--
-- Indexes for table `temp_contacts`
--
ALTER TABLE `temp_contacts`
  ADD PRIMARY KEY (`tc_id`);

--
-- Indexes for table `temp_seq`
--
ALTER TABLE `temp_seq`
  ADD PRIMARY KEY (`seq_id`);

--
-- Indexes for table `test`
--
ALTER TABLE `test`
  ADD PRIMARY KEY (`id`);

--
-- Indexes for table `tool_versions`
--
ALTER TABLE `tool_versions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_tool_versions_tool` (`tool_id`);

--
-- Indexes for table `tools`
--
ALTER TABLE `tools`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `tool_key` (`tool_key`);

--
-- Indexes for table `trigger_execution_rules`
--
ALTER TABLE `trigger_execution_rules`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_rule_time` (`rule_id`,`id`),
  ADD KEY `idx_execution` (`execution_id`);

--
-- Indexes for table `trigger_executions`
--
ALTER TABLE `trigger_executions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_type_time` (`event_type`,`created_at`),
  ADD KEY `idx_case` (`case_id`),
  ADD KEY `idx_contact` (`contact_id`),
  ADD KEY `idx_created` (`created_at`),
  ADD KEY `idx_status_id` (`status`,`id`),
  ADD KEY `idx_event_id` (`event_type`,`id`);

--
-- Indexes for table `trigger_rule_actions`
--
ALTER TABLE `trigger_rule_actions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_rule` (`rule_id`,`active`,`position`);

--
-- Indexes for table `trigger_rules`
--
ALTER TABLE `trigger_rules`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_event_active` (`event_type`,`active`,`position`);

--
-- Indexes for table `ui_config`
--
ALTER TABLE `ui_config`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uq_ui_config_scope` (`scope`,`user_id`,`role`,`config_key`);

--
-- Indexes for table `ui_config_versions`
--
ALTER TABLE `ui_config_versions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ui_config_versions_config` (`ui_config_id`,`id`);

--
-- Indexes for table `user_availability`
--
ALTER TABLE `user_availability`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_ua_user_weekday` (`user`,`weekday`,`active`);

--
-- Indexes for table `user_recovery_pending`
--
ALTER TABLE `user_recovery_pending`
  ADD PRIMARY KEY (`user`);

--
-- Indexes for table `user_secrets`
--
ALTER TABLE `user_secrets`
  ADD PRIMARY KEY (`user`),
  ADD KEY `idx_reset_token` (`reset_token`);

--
-- Indexes for table `users`
--
ALTER TABLE `users`
  ADD PRIMARY KEY (`user`);

--
-- Indexes for table `video_slug_aliases`
--
ALTER TABLE `video_slug_aliases`
  ADD PRIMARY KEY (`slug`),
  ADD KEY `idx_video_id` (`video_id`);

--
-- Indexes for table `video_views`
--
ALTER TABLE `video_views`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_video_contact` (`video_id`,`contact_id`),
  ADD KEY `idx_contact_opened` (`contact_id`,`opened_at`);

--
-- Indexes for table `videos`
--
ALTER TABLE `videos`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `slug` (`slug`),
  ADD KEY `idx_slug_published` (`slug`,`is_published`);

--
-- Indexes for table `workflow_execution_steps`
--
ALTER TABLE `workflow_execution_steps`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_execution_step` (`workflow_execution_id`,`step_number`,`executed_at` DESC),
  ADD KEY `idx_execution` (`workflow_execution_id`);

--
-- Indexes for table `workflow_executions`
--
ALTER TABLE `workflow_executions`
  ADD PRIMARY KEY (`id`),
  ADD KEY `idx_workflow_status` (`workflow_id`,`status`),
  ADD KEY `idx_status` (`status`),
  ADD KEY `idx_wf_exec_contact` (`contact_id`),
  ADD KEY `idx_wf_exec_created` (`created_at`),
  ADD KEY `idx_wf_exec_case` (`case_id`);

--
-- Indexes for table `workflow_steps`
--
ALTER TABLE `workflow_steps`
  ADD PRIMARY KEY (`id`),
  ADD UNIQUE KEY `uk_workflow_version_step` (`workflow_id`,`version`,`step_number`),
  ADD KEY `idx_workflow` (`workflow_id`);

--
-- Indexes for table `workflow_versions`
--
ALTER TABLE `workflow_versions`
  ADD PRIMARY KEY (`workflow_id`,`version`);

--
-- Indexes for table `workflows`
--
ALTER TABLE `workflows`
  ADD PRIMARY KEY (`id`);

--
-- AUTO_INCREMENT for dumped tables
--

--
-- AUTO_INCREMENT for table `admin_audit_log`
--
ALTER TABLE `admin_audit_log`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `admin_saved_queries`
--
ALTER TABLE `admin_saved_queries`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ai_calls`
--
ALTER TABLE `ai_calls`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ai_change_log`
--
ALTER TABLE `ai_change_log`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ai_match_sets`
--
ALTER TABLE `ai_match_sets`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ai_match_types`
--
ALTER TABLE `ai_match_types`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `api_keys`
--
ALTER TABLE `api_keys`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `api_saved_requests`
--
ALTER TABLE `api_saved_requests`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `app_settings_versions`
--
ALTER TABLE `app_settings_versions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `appts`
--
ALTER TABLE `appts`
  MODIFY `appt_id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `availability_blocks`
--
ALTER TABLE `availability_blocks`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `billing_charges`
--
ALTER TABLE `billing_charges`
  MODIFY `charge_id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `billing_funds`
--
ALTER TABLE `billing_funds`
  MODIFY `fund_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `billing_invoices`
--
ALTER TABLE `billing_invoices`
  MODIFY `invoice_id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `billing_items`
--
ALTER TABLE `billing_items`
  MODIFY `item_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `billing_ledger`
--
ALTER TABLE `billing_ledger`
  MODIFY `entry_id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `billing_payments`
--
ALTER TABLE `billing_payments`
  MODIFY `payment_id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `booking_views`
--
ALTER TABLE `booking_views`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `brands`
--
ALTER TABLE `brands`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `calendar_type_options`
--
ALTER TABLE `calendar_type_options`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `campaign_clicks`
--
ALTER TABLE `campaign_clicks`
  MODIFY `click_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `campaign_contacts`
--
ALTER TABLE `campaign_contacts`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `campaign_results`
--
ALTER TABLE `campaign_results`
  MODIFY `result_id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `campaign_segments`
--
ALTER TABLE `campaign_segments`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `campaigns`
--
ALTER TABLE `campaigns`
  MODIFY `campaign_id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `case_relate`
--
ALTER TABLE `case_relate`
  MODIFY `case_relate_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `case_requirement_overrides`
--
ALTER TABLE `case_requirement_overrides`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `case_stage_aged_emitted`
--
ALTER TABLE `case_stage_aged_emitted`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `case_stage_log`
--
ALTER TABLE `case_stage_log`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `casey_card_steps`
--
ALTER TABLE `casey_card_steps`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `casey_cards`
--
ALTER TABLE `casey_cards`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `casey_chats`
--
ALTER TABLE `casey_chats`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `casey_messages`
--
ALTER TABLE `casey_messages`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `casey_notes`
--
ALTER TABLE `casey_notes`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `channel_grants`
--
ALTER TABLE `channel_grants`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `checkitems`
--
ALTER TABLE `checkitems`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `checkitems1`
--
ALTER TABLE `checkitems1`
  MODIFY `checkitem_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `checklists`
--
ALTER TABLE `checklists`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `checklists1`
--
ALTER TABLE `checklists1`
  MODIFY `checklist_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `client_upload_batches`
--
ALTER TABLE `client_upload_batches`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `code_run_confirms`
--
ALTER TABLE `code_run_confirms`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comm_consent_events`
--
ALTER TABLE `comm_consent_events`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comm_tag_events`
--
ALTER TABLE `comm_tag_events`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT 'Surrogate key; the order of events';

--
-- AUTO_INCREMENT for table `comm_tags`
--
ALTER TABLE `comm_tags`
  MODIFY `id` int NOT NULL AUTO_INCREMENT COMMENT 'Surrogate key';

--
-- AUTO_INCREMENT for table `comms_eval_reviews`
--
ALTER TABLE `comms_eval_reviews`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comms_media`
--
ALTER TABLE `comms_media`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comms_no_transcribe`
--
ALTER TABLE `comms_no_transcribe`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comms_stt_jobs`
--
ALTER TABLE `comms_stt_jobs`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comms_summaries`
--
ALTER TABLE `comms_summaries`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `comms_transcripts`
--
ALTER TABLE `comms_transcripts`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contact_addresses`
--
ALTER TABLE `contact_addresses`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contact_emails`
--
ALTER TABLE `contact_emails`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contact_phones`
--
ALTER TABLE `contact_phones`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contact_relations`
--
ALTER TABLE `contact_relations`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contact_roles`
--
ALTER TABLE `contact_roles`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contacts`
--
ALTER TABLE `contacts`
  MODIFY `contact_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `contract_templates`
--
ALTER TABLE `contract_templates`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `court_ai_log`
--
ALTER TABLE `court_ai_log`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `court_doc_files`
--
ALTER TABLE `court_doc_files`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `court_docket_entries`
--
ALTER TABLE `court_docket_entries`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `credentials`
--
ALTER TABLE `credentials`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `cta_executions`
--
ALTER TABLE `cta_executions`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `cta_links`
--
ALTER TABLE `cta_links`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `decision_requests`
--
ALTER TABLE `decision_requests`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `default`
--
ALTER TABLE `default`
  MODIFY `default_id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `document_links`
--
ALTER TABLE `document_links`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `document_sync_roots`
--
ALTER TABLE `document_sync_roots`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `documents`
--
ALTER TABLE `documents`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `domain_event_queue`
--
ALTER TABLE `domain_event_queue`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_credentials`
--
ALTER TABLE `email_credentials`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_designs`
--
ALTER TABLE `email_designs`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT COMMENT 'the design id; campaigns.design_id points here';

--
-- AUTO_INCREMENT for table `email_ingest_executions`
--
ALTER TABLE `email_ingest_executions`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_ingest_log_suppressions`
--
ALTER TABLE `email_ingest_log_suppressions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_ingest_rule_actions`
--
ALTER TABLE `email_ingest_rule_actions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_ingest_rule_changes`
--
ALTER TABLE `email_ingest_rule_changes`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_ingest_rules`
--
ALTER TABLE `email_ingest_rules`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_ingest_sources`
--
ALTER TABLE `email_ingest_sources`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `email_log`
--
ALTER TABLE `email_log`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `entitlement_denies`
--
ALTER TABLE `entitlement_denies`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `events`
--
ALTER TABLE `events`
  MODIFY `event_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `feature_request_comments`
--
ALTER TABLE `feature_request_comments`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `feature_request_votes`
--
ALTER TABLE `feature_request_votes`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `feature_requests`
--
ALTER TABLE `feature_requests`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `field_defs`
--
ALTER TABLE `field_defs`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `firm_blocks`
--
ALTER TABLE `firm_blocks`
  MODIFY `block_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `followup_digests`
--
ALTER TABLE `followup_digests`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `followup_events`
--
ALTER TABLE `followup_events`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `followup_items`
--
ALTER TABLE `followup_items`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `form_submissions`
--
ALTER TABLE `form_submissions`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `form_template_versions`
--
ALTER TABLE `form_template_versions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `form_templates`
--
ALTER TABLE `form_templates`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `hook_delivery_logs`
--
ALTER TABLE `hook_delivery_logs`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `hook_executions`
--
ALTER TABLE `hook_executions`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `hook_targets`
--
ALTER TABLE `hook_targets`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `hooks`
--
ALTER TABLE `hooks`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `host_routes`
--
ALTER TABLE `host_routes`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `hosts`
--
ALTER TABLE `hosts`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `image_library`
--
ALTER TABLE `image_library`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `inbox_views`
--
ALTER TABLE `inbox_views`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `issue_reports`
--
ALTER TABLE `issue_reports`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `job_results`
--
ALTER TABLE `job_results`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `jwt_api_audit_log`
--
ALTER TABLE `jwt_api_audit_log`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `key_renewal_requests`
--
ALTER TABLE `key_renewal_requests`
  MODIFY `id` int NOT NULL AUTO_INCREMENT COMMENT 'Request id; the email link names it (?open=tabPanel~adminReadonlyKeys~renew-<id>).';

--
-- AUTO_INCREMENT for table `legacy_route_log`
--
ALTER TABLE `legacy_route_log`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `log`
--
ALTER TABLE `log`
  MODIFY `log_id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mail_attachment_filings`
--
ALTER TABLE `mail_attachment_filings`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mail_image_senders`
--
ALTER TABLE `mail_image_senders`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mail_messages`
--
ALTER TABLE `mail_messages`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mail_sends`
--
ALTER TABLE `mail_sends`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mailboxes`
--
ALTER TABLE `mailboxes`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_auth_requests`
--
ALTER TABLE `mcp_auth_requests`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_call_log`
--
ALTER TABLE `mcp_call_log`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_clients`
--
ALTER TABLE `mcp_clients`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_drafts`
--
ALTER TABLE `mcp_drafts`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_grant_levels`
--
ALTER TABLE `mcp_grant_levels`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_grants`
--
ALTER TABLE `mcp_grants`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_snippets`
--
ALTER TABLE `mcp_snippets`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `mcp_tokens`
--
ALTER TABLE `mcp_tokens`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `page_visits`
--
ALTER TABLE `page_visits`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `pages`
--
ALTER TABLE `pages`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `payment_failed`
--
ALTER TABLE `payment_failed`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_event_log`
--
ALTER TABLE `phone_event_log`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_ingest_executions`
--
ALTER TABLE `phone_ingest_executions`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_ingest_rule_actions`
--
ALTER TABLE `phone_ingest_rule_actions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_ingest_rule_changes`
--
ALTER TABLE `phone_ingest_rule_changes`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_ingest_rules`
--
ALTER TABLE `phone_ingest_rules`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_lines`
--
ALTER TABLE `phone_lines`
  MODIFY `id` tinyint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `phone_log_suppressions`
--
ALTER TABLE `phone_log_suppressions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `pipeline_stage_requirements`
--
ALTER TABLE `pipeline_stage_requirements`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `pipeline_stages`
--
ALTER TABLE `pipeline_stages`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `pipeline_templates`
--
ALTER TABLE `pipeline_templates`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `portal_access_log`
--
ALTER TABLE `portal_access_log`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `portal_cards`
--
ALTER TABLE `portal_cards`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `portal_login_pins`
--
ALTER TABLE `portal_login_pins`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `query_log`
--
ALTER TABLE `query_log`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `rc_messages_log`
--
ALTER TABLE `rc_messages_log`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `rc_sms_log`
--
ALTER TABLE `rc_sms_log`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `readonly_api_keys`
--
ALTER TABLE `readonly_api_keys`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `readonly_query_log`
--
ALTER TABLE `readonly_query_log`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `redirects`
--
ALTER TABLE `redirects`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `report_definition_versions`
--
ALTER TABLE `report_definition_versions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `report_definitions`
--
ALTER TABLE `report_definitions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `report_runs`
--
ALTER TABLE `report_runs`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `request_idempotency`
--
ALTER TABLE `request_idempotency`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ringcentral_temp`
--
ALTER TABLE `ringcentral_temp`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `rw_scratch`
--
ALTER TABLE `rw_scratch`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `scheduled_jobs`
--
ALTER TABLE `scheduled_jobs`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `seq_steps`
--
ALTER TABLE `seq_steps`
  MODIFY `seq_step_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `seq_types`
--
ALTER TABLE `seq_types`
  MODIFY `seq_type_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `sequence_enrollments`
--
ALTER TABLE `sequence_enrollments`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `sequence_step_log`
--
ALTER TABLE `sequence_step_log`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `sequence_steps`
--
ALTER TABLE `sequence_steps`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `sequence_templates`
--
ALTER TABLE `sequence_templates`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `sequences`
--
ALTER TABLE `sequences`
  MODIFY `seq_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `settings`
--
ALTER TABLE `settings`
  MODIFY `setting_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `shared_values_history`
--
ALTER TABLE `shared_values_history`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `signing_request_events`
--
ALTER TABLE `signing_request_events`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `signing_requests`
--
ALTER TABLE `signing_requests`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `streak_boards`
--
ALTER TABLE `streak_boards`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `streak_checkins`
--
ALTER TABLE `streak_checkins`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `streak_messages`
--
ALTER TABLE `streak_messages`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `system_alerts`
--
ALTER TABLE `system_alerts`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `tasks`
--
ALTER TABLE `tasks`
  MODIFY `task_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `temp_contacts`
--
ALTER TABLE `temp_contacts`
  MODIFY `tc_id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `temp_seq`
--
ALTER TABLE `temp_seq`
  MODIFY `seq_id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `test`
--
ALTER TABLE `test`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `tool_versions`
--
ALTER TABLE `tool_versions`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `tools`
--
ALTER TABLE `tools`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `trigger_execution_rules`
--
ALTER TABLE `trigger_execution_rules`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `trigger_executions`
--
ALTER TABLE `trigger_executions`
  MODIFY `id` bigint unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `trigger_rule_actions`
--
ALTER TABLE `trigger_rule_actions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `trigger_rules`
--
ALTER TABLE `trigger_rules`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ui_config`
--
ALTER TABLE `ui_config`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `ui_config_versions`
--
ALTER TABLE `ui_config_versions`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `user_availability`
--
ALTER TABLE `user_availability`
  MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `users`
--
ALTER TABLE `users`
  MODIFY `user` tinyint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `video_views`
--
ALTER TABLE `video_views`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `videos`
--
ALTER TABLE `videos`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `workflow_execution_steps`
--
ALTER TABLE `workflow_execution_steps`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `workflow_executions`
--
ALTER TABLE `workflow_executions`
  MODIFY `id` bigint NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `workflow_steps`
--
ALTER TABLE `workflow_steps`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- AUTO_INCREMENT for table `workflows`
--
ALTER TABLE `workflows`
  MODIFY `id` int NOT NULL AUTO_INCREMENT;

--
-- Constraints for dumped tables
--

--
-- Constraints for table `ai_match_types`
--
ALTER TABLE `ai_match_types`
  ADD CONSTRAINT `fk_amt_set` FOREIGN KEY (`set_id`) REFERENCES `ai_match_sets` (`id`);

--
-- Constraints for table `billing_charges`
--
ALTER TABLE `billing_charges`
  ADD CONSTRAINT `fk_billing_charges_invoice` FOREIGN KEY (`invoice_id`) REFERENCES `billing_invoices` (`invoice_id`),
  ADD CONSTRAINT `fk_billing_charges_item` FOREIGN KEY (`item_id`) REFERENCES `billing_items` (`item_id`);

--
-- Constraints for table `billing_items`
--
ALTER TABLE `billing_items`
  ADD CONSTRAINT `fk_billing_items_fund` FOREIGN KEY (`default_fund_id`) REFERENCES `billing_funds` (`fund_id`);

--
-- Constraints for table `billing_ledger`
--
ALTER TABLE `billing_ledger`
  ADD CONSTRAINT `fk_billing_ledger_charge` FOREIGN KEY (`charge_id`) REFERENCES `billing_charges` (`charge_id`),
  ADD CONSTRAINT `fk_billing_ledger_fund` FOREIGN KEY (`fund_id`) REFERENCES `billing_funds` (`fund_id`),
  ADD CONSTRAINT `fk_billing_ledger_invoice` FOREIGN KEY (`invoice_id`) REFERENCES `billing_invoices` (`invoice_id`),
  ADD CONSTRAINT `fk_billing_ledger_payment` FOREIGN KEY (`payment_id`) REFERENCES `billing_payments` (`payment_id`),
  ADD CONSTRAINT `fk_billing_ledger_reverses` FOREIGN KEY (`reverses_entry_id`) REFERENCES `billing_ledger` (`entry_id`);

--
-- Constraints for table `billing_payments`
--
ALTER TABLE `billing_payments`
  ADD CONSTRAINT `fk_billing_payments_fund` FOREIGN KEY (`fund_id`) REFERENCES `billing_funds` (`fund_id`),
  ADD CONSTRAINT `fk_billing_payments_refunds` FOREIGN KEY (`refunds_payment_id`) REFERENCES `billing_payments` (`payment_id`);

--
-- Constraints for table `campaign_contacts`
--
ALTER TABLE `campaign_contacts`
  ADD CONSTRAINT `fk_cc_campaign` FOREIGN KEY (`campaign_id`) REFERENCES `campaigns` (`campaign_id`) ON DELETE CASCADE,
  ADD CONSTRAINT `fk_cc_contact` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`contact_id`) ON DELETE CASCADE;

--
-- Constraints for table `casey_card_steps`
--
ALTER TABLE `casey_card_steps`
  ADD CONSTRAINT `fk_casey_card_steps_card` FOREIGN KEY (`card_id`) REFERENCES `casey_cards` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT;

--
-- Constraints for table `casey_cards`
--
ALTER TABLE `casey_cards`
  ADD CONSTRAINT `fk_casey_cards_chat` FOREIGN KEY (`chat_id`) REFERENCES `casey_chats` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT;

--
-- Constraints for table `casey_messages`
--
ALTER TABLE `casey_messages`
  ADD CONSTRAINT `fk_casey_messages_chat` FOREIGN KEY (`chat_id`) REFERENCES `casey_chats` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT;

--
-- Constraints for table `checkitems`
--
ALTER TABLE `checkitems`
  ADD CONSTRAINT `checkitems_ibfk_1` FOREIGN KEY (`checklist_id`) REFERENCES `checklists` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `contact_addresses`
--
ALTER TABLE `contact_addresses`
  ADD CONSTRAINT `fk_contact_addresses_contact` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`contact_id`) ON DELETE CASCADE;

--
-- Constraints for table `contact_emails`
--
ALTER TABLE `contact_emails`
  ADD CONSTRAINT `fk_contact_emails_contact` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`contact_id`) ON DELETE CASCADE;

--
-- Constraints for table `contact_phones`
--
ALTER TABLE `contact_phones`
  ADD CONSTRAINT `fk_contact_phones_contact` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`contact_id`) ON DELETE CASCADE;

--
-- Constraints for table `contact_relations`
--
ALTER TABLE `contact_relations`
  ADD CONSTRAINT `fk_cr_contact_a` FOREIGN KEY (`contact_a_id`) REFERENCES `contacts` (`contact_id`) ON DELETE RESTRICT,
  ADD CONSTRAINT `fk_cr_contact_b` FOREIGN KEY (`contact_b_id`) REFERENCES `contacts` (`contact_id`) ON DELETE RESTRICT,
  ADD CONSTRAINT `fk_cr_type_code` FOREIGN KEY (`type_code`) REFERENCES `contact_relation_types` (`type_code`) ON DELETE RESTRICT;

--
-- Constraints for table `court_item_policy`
--
ALTER TABLE `court_item_policy`
  ADD CONSTRAINT `fk_cip_type` FOREIGN KEY (`type_id`) REFERENCES `ai_match_types` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `email_credentials`
--
ALTER TABLE `email_credentials`
  ADD CONSTRAINT `fk_email_credentials_credential` FOREIGN KEY (`credential_id`) REFERENCES `credentials` (`id`);

--
-- Constraints for table `email_ingest_executions`
--
ALTER TABLE `email_ingest_executions`
  ADD CONSTRAINT `fk_eie_source` FOREIGN KEY (`source_id`) REFERENCES `email_ingest_sources` (`id`) ON DELETE SET NULL;

--
-- Constraints for table `email_ingest_rule_actions`
--
ALTER TABLE `email_ingest_rule_actions`
  ADD CONSTRAINT `fk_eira_rule` FOREIGN KEY (`rule_id`) REFERENCES `email_ingest_rules` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `feature_request_comments`
--
ALTER TABLE `feature_request_comments`
  ADD CONSTRAINT `feature_request_comments_ibfk_1` FOREIGN KEY (`request_id`) REFERENCES `feature_requests` (`id`) ON DELETE CASCADE,
  ADD CONSTRAINT `feature_request_comments_ibfk_2` FOREIGN KEY (`parent_comment_id`) REFERENCES `feature_request_comments` (`id`) ON DELETE SET NULL;

--
-- Constraints for table `feature_request_votes`
--
ALTER TABLE `feature_request_votes`
  ADD CONSTRAINT `feature_request_votes_ibfk_1` FOREIGN KEY (`request_id`) REFERENCES `feature_requests` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `hook_delivery_logs`
--
ALTER TABLE `hook_delivery_logs`
  ADD CONSTRAINT `fk_delivery_execution` FOREIGN KEY (`execution_id`) REFERENCES `hook_executions` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `hook_targets`
--
ALTER TABLE `hook_targets`
  ADD CONSTRAINT `fk_hook_targets_cred` FOREIGN KEY (`credential_id`) REFERENCES `credentials` (`id`) ON DELETE SET NULL,
  ADD CONSTRAINT `fk_hook_targets_hook` FOREIGN KEY (`hook_id`) REFERENCES `hooks` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `key_renewal_requests`
--
ALTER TABLE `key_renewal_requests`
  ADD CONSTRAINT `fk_krr_key` FOREIGN KEY (`key_id`) REFERENCES `readonly_api_keys` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

--
-- Constraints for table `mailboxes`
--
ALTER TABLE `mailboxes`
  ADD CONSTRAINT `fk_mailboxes_send_credential` FOREIGN KEY (`send_credential_id`) REFERENCES `email_credentials` (`id`) ON DELETE RESTRICT;

--
-- Constraints for table `mcp_auth_requests`
--
ALTER TABLE `mcp_auth_requests`
  ADD CONSTRAINT `fk_mcp_auth_requests_client` FOREIGN KEY (`mcp_client_id`) REFERENCES `mcp_clients` (`id`);

--
-- Constraints for table `mcp_drafts`
--
ALTER TABLE `mcp_drafts`
  ADD CONSTRAINT `fk_mcp_drafts_grant` FOREIGN KEY (`grant_id`) REFERENCES `mcp_grants` (`id`);

--
-- Constraints for table `mcp_grant_levels`
--
ALTER TABLE `mcp_grant_levels`
  ADD CONSTRAINT `fk_mcp_grant_levels_grant` FOREIGN KEY (`grant_id`) REFERENCES `mcp_grants` (`id`);

--
-- Constraints for table `mcp_grants`
--
ALTER TABLE `mcp_grants`
  ADD CONSTRAINT `fk_mcp_grants_client` FOREIGN KEY (`mcp_client_id`) REFERENCES `mcp_clients` (`id`);

--
-- Constraints for table `mcp_snippets`
--
ALTER TABLE `mcp_snippets`
  ADD CONSTRAINT `fk_mcp_snippets_grant` FOREIGN KEY (`grant_id`) REFERENCES `mcp_grants` (`id`);

--
-- Constraints for table `mcp_tokens`
--
ALTER TABLE `mcp_tokens`
  ADD CONSTRAINT `fk_mcp_tokens_grant` FOREIGN KEY (`grant_id`) REFERENCES `mcp_grants` (`id`);

--
-- Constraints for table `phone_ingest_rule_actions`
--
ALTER TABLE `phone_ingest_rule_actions`
  ADD CONSTRAINT `fk_pira_rule` FOREIGN KEY (`rule_id`) REFERENCES `phone_ingest_rules` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `phone_lines`
--
ALTER TABLE `phone_lines`
  ADD CONSTRAINT `fk_phone_lines_credential` FOREIGN KEY (`credential_id`) REFERENCES `credentials` (`id`);

--
-- Constraints for table `readonly_api_keys`
--
ALTER TABLE `readonly_api_keys`
  ADD CONSTRAINT `fk_rok_parent` FOREIGN KEY (`parent_key_id`) REFERENCES `readonly_api_keys` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

--
-- Constraints for table `readonly_query_log`
--
ALTER TABLE `readonly_query_log`
  ADD CONSTRAINT `fk_rqlog_key` FOREIGN KEY (`api_key_id`) REFERENCES `readonly_api_keys` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `request_idempotency`
--
ALTER TABLE `request_idempotency`
  ADD CONSTRAINT `fk_request_idempotency_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`user`) ON DELETE CASCADE;

--
-- Constraints for table `sequence_enrollments`
--
ALTER TABLE `sequence_enrollments`
  ADD CONSTRAINT `fk_seq_enroll_contact` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`contact_id`) ON DELETE RESTRICT,
  ADD CONSTRAINT `fk_seq_enroll_template` FOREIGN KEY (`template_id`) REFERENCES `sequence_templates` (`id`) ON DELETE RESTRICT;

--
-- Constraints for table `sequence_step_log`
--
ALTER TABLE `sequence_step_log`
  ADD CONSTRAINT `fk_seq_log_enrollment` FOREIGN KEY (`enrollment_id`) REFERENCES `sequence_enrollments` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `sequence_steps`
--
ALTER TABLE `sequence_steps`
  ADD CONSTRAINT `fk_seq_steps_template` FOREIGN KEY (`template_id`) REFERENCES `sequence_templates` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `sequence_template_versions`
--
ALTER TABLE `sequence_template_versions`
  ADD CONSTRAINT `fk_stv_template` FOREIGN KEY (`template_id`) REFERENCES `sequence_templates` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `shared_values`
--
ALTER TABLE `shared_values`
  ADD CONSTRAINT `fk_shared_values_ns` FOREIGN KEY (`ns`) REFERENCES `shared_namespaces` (`ns`) ON DELETE CASCADE;

--
-- Constraints for table `tool_versions`
--
ALTER TABLE `tool_versions`
  ADD CONSTRAINT `fk_tool_versions_tool` FOREIGN KEY (`tool_id`) REFERENCES `tools` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `trigger_execution_rules`
--
ALTER TABLE `trigger_execution_rules`
  ADD CONSTRAINT `fk_trigger_execution_rules_exec` FOREIGN KEY (`execution_id`) REFERENCES `trigger_executions` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `trigger_rule_actions`
--
ALTER TABLE `trigger_rule_actions`
  ADD CONSTRAINT `fk_trigger_rule_actions_rule` FOREIGN KEY (`rule_id`) REFERENCES `trigger_rules` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `ui_config_versions`
--
ALTER TABLE `ui_config_versions`
  ADD CONSTRAINT `fk_ui_config_versions_config` FOREIGN KEY (`ui_config_id`) REFERENCES `ui_config` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `video_slug_aliases`
--
ALTER TABLE `video_slug_aliases`
  ADD CONSTRAINT `fk_video_slug_aliases_video` FOREIGN KEY (`video_id`) REFERENCES `videos` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `video_views`
--
ALTER TABLE `video_views`
  ADD CONSTRAINT `fk_video_views_video` FOREIGN KEY (`video_id`) REFERENCES `videos` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `workflow_execution_steps`
--
ALTER TABLE `workflow_execution_steps`
  ADD CONSTRAINT `fk_wf_exec_steps_execution` FOREIGN KEY (`workflow_execution_id`) REFERENCES `workflow_executions` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `workflow_executions`
--
ALTER TABLE `workflow_executions`
  ADD CONSTRAINT `fk_workflow_executions_workflow` FOREIGN KEY (`workflow_id`) REFERENCES `workflows` (`id`) ON DELETE RESTRICT;

--
-- Constraints for table `workflow_steps`
--
ALTER TABLE `workflow_steps`
  ADD CONSTRAINT `fk_workflow_steps_workflow` FOREIGN KEY (`workflow_id`) REFERENCES `workflows` (`id`) ON DELETE CASCADE;

--
-- Constraints for table `workflow_versions`
--
ALTER TABLE `workflow_versions`
  ADD CONSTRAINT `fk_wfv_workflow` FOREIGN KEY (`workflow_id`) REFERENCES `workflows` (`id`) ON DELETE CASCADE;

SET FOREIGN_KEY_CHECKS = 1;
COMMIT;

/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
