-- Brands BR6a — the columns behind {{staff.*}}: cases.staff_user (the person who
-- carries a case) and brands.staff_user (a brand's default person), and the
-- brands.public_url comment brought up to BR4a.
-- Applied 2026-12-08 by scripts/brandsBr6aStaffColumns.js --apply (CHECK by
-- default; three statements under a 5 s lock wait; 1440 cases, 1 brand, every
-- staff_user NULL). The script is the record of the checks around them.

ALTER TABLE `cases`
  ADD COLUMN `staff_user` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention): the staff member who carries this case; NULL = nobody set. Set by staff on the case, never derived. Read as {{staff.*}} by a message about the case that has no appointment of its own (an appointment''s person is appts.appt_with)' AFTER `brand_id`,
  ALGORITHM=INSTANT;

ALTER TABLE `brands`
  ADD COLUMN `staff_user` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention): the brand''s default person; NULL = inherit the firm setting firm_default_staff. Read as {{staff.*}} by a branded message whose appointment or case names nobody' AFTER `email_from`,
  ALGORITHM=INSTANT;

ALTER TABLE `brands`
  MODIFY COLUMN `public_url` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'https base URL the brand''s client links are minted on, no trailing slash; NULL = the brand''s primary public host (hosts.brand_id) when it has one, else the firm''s public URL',
  ALGORITHM=INSTANT;
