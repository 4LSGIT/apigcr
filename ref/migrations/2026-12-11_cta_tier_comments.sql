-- CTA tier — the column comments of `cta_executions` that the move of cta_links / cta_executions to the lib/sqlGuard
-- SENSITIVE tier (2026-12-11, ref/CTA_DESIGN.md R3) made false: plan_result and inputs said "readable via RO keys".
-- Applied by scripts/ctaTierComments.js --apply (CHECK by default; it asserts the shape, collation, position, keys,
-- rows and every other comment are unchanged). Comment-only; the script is the record of the text
-- (tests/ctaTierComments.mysql.test.js fails when this file and the script disagree).

ALTER TABLE `cta_executions` MODIFY COLUMN `plan_result` json DEFAULT NULL
  COMMENT 'per-step [{fn, ok, output|error, ms}], outputs truncated ~2k/step; can hold client data (e.g. lookup_contact). lib/sqlGuard SENSITIVE tier: a session key reads it only with sql.ro.sensitive';

ALTER TABLE `cta_executions` MODIFY COLUMN `inputs` json DEFAULT NULL
  COMMENT 'clicker inputs (CTA_DESIGN §12) as the plan ran with them: {name: normalized value}, defaults applied, omitted optionals absent; NULL = option declares no inputs. A public clicker''s own text; lib/sqlGuard SENSITIVE tier like plan_result: a session key reads it only with sql.ro.sensitive';
