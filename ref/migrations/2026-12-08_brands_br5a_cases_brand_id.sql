-- Brands BR5a — cases.brand_id: the brand a case belongs to (NULL = the firm).
-- Applied 2026-12-08 by scripts/brandsBr5CasesBrandId.js --apply (CHECK by
-- default; one statement under a 5 s lock wait; 1440 cases, none branded).
-- The script is the record of the checks around it.

ALTER TABLE `cases`
  ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this case belongs to; NULL = the firm. Set by staff on the case, never derived. Read by sends about the case that have no appointment of their own, and offered as the brand of an appointment made on the case. No FK: brands are deactivated, never deleted' AFTER `bk_7steps_course`,
  ALGORITHM=INSTANT;
