-- 2026-12-24 — the closed-days editor (Availability Manager → The firm)
--
-- APPLIED BY: node scripts/closedDaysEditorMigrate.js --apply, BEFORE the code
-- lands. This is the record of what it runs; do not run it by hand: the values
-- of (2) are looked up at run time, and lock_wait_timeout must be on the
-- session that runs (1) and (3).

SET SESSION lock_wait_timeout = 5;

-- 1. closures made from the firm's own list
ALTER TABLE firm_blocks
  MODIFY COLUMN source enum('shabbos','yom_tov','manual','rule') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'manual' COMMENT 'rule = made from the firm''s closed-days list (services/closedDaysService.js), replaced whenever the list is saved; shabbos / yom_tov = the generator before it; manual = typed in, never touched by code',
  ALGORITHM=INSTANT;

-- 2. settings, only where absent
--   firm_calendars       the holiday calendars the list already uses
--   firm_hours           09:00–18:00, but none on a weekday the list closes
--   firm_calendar_data   { from, to, zip, sunsets, holidays }, two years ahead
-- INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, ?);

-- 3. empty, and nothing read it
DROP TABLE holidays;

-- 4. app_settings_versions: the table COMMENT names its second writer
-- ALTER TABLE app_settings_versions COMMENT = '…';  (text: HISTORY_COMMENT in the script)
