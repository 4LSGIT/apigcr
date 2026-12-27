-- Leads L1b — three nullable columns: a booking view may ask for a case
-- (booking_views.create_case_type), and a booking page's link preview may have
-- its own picture (booking_views.share_image_url, brands.share_image_url).
--
-- DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, THEN THE CODE.
--   1. node scripts/leadsL1bMigrate.js           (CHECK)
--   2. node scripts/leadsL1bMigrate.js --apply
--   3. land + deploy leads L1b
-- Deployed first, the code names the columns: saving a booking view or a brand
-- answers 500 until this has run. Reads, bookings and the public pages go on.
--
-- Run it through the script, not the SU console: the script sets
-- lock_wait_timeout, reads the live state first, adds only what is absent,
-- refuses a column of another shape, verifies the result and may be run again.
-- The statements below are the script's own, byte for byte
-- (tests/leadsL1b.migrate.test.js compares the two).
--
-- Every column is NULL on every existing row, and NULL is "as before". No
-- index, no foreign key, no data written. The columns inherit their table's
-- utf8mb4_general_ci (ref/SCHEMA_CONVENTIONS.md).
ALTER TABLE booking_views ADD COLUMN create_case_type varchar(40) DEFAULT NULL COMMENT 'Leads L1b: a booking on this view belongs to a case. NULL = no case (the appointment is linked to the contact only). A value = one of the firm''s case types (setting fe-case_types): the booking reuses the contact''s open lead, else creates a case of this type, before the appointment is written (routes/booking.js bookingCase). App-validated, not DB-enforced';
ALTER TABLE booking_views ADD COLUMN share_image_url varchar(500) DEFAULT NULL COMMENT 'Leads L1b: the picture a link preview of this booking page shows (og:image, lib/shellMeta.js). An https address of a PNG or JPG, never an SVG (lib/shareImageUrl). NULL = the brand''s share_image_url, else the logo when it is not an SVG';
ALTER TABLE brands ADD COLUMN share_image_url varchar(500) DEFAULT NULL COMMENT 'Leads L1b: the picture a link preview of the brand''s booking pages shows (og:image, lib/shellMeta.js) unless the view has its own. An https address of a PNG or JPG, never an SVG (lib/shareImageUrl). NULL = none: the logo is used when it is not an SVG';
