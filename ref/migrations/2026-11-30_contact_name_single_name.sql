-- 2026-11-30 — single-name contacts: the contact name triggers (person branch).
--
-- A person with a blank last name used to get contact_name "Sharron " (CONCAT_WS
-- keeps the empty part's separator; nothing trimmed it) and contact_lfm_name
-- ", Sharron" — which also names that client's Dropbox folder. Live: contacts
-- 1309 and 1405, the only two person rows out of 3,326 the new bodies change
-- (BINARY-compared against the live table, 2026-11-30).
--
-- New person branch:
--   contact_name     — the same expression, TRIMmed.
--   contact_lfm_name — blank last name → "First Middle"; otherwise unchanged.
-- Unchanged: the org branch of every column, and contact_rname.
--
-- APPLIED BY scripts/contactSingleNameMigrate.js — do not paste these by hand.
-- The script swaps each trigger with no gap: it creates the new body under a
-- temporary name FOLLOWS the old one (proving the CREATE privilege before
-- anything is dropped), drops the old, recreates the real name, drops the
-- temporary, keeps each trigger's saved sql_mode, and re-derives the rows the
-- old body broke. Each statement below ends with ';' at end of line.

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
      )), CONCAT(' ', ' '), ' '));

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
      )), CONCAT(' ', ' '), ' '));
