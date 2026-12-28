-- Leads L1c — the COMMENT on cases.brand_id, which said the brand is "set by staff on the
-- case, never derived". Since L1c a case that a booking page creates is stamped with its
-- view's brand (routes/booking.js bookingCase); a lead a booking joins keeps its own.
-- Applied by scripts/leadsL1cCaseBrandComment.js --apply (CHECK by default; it asserts the
-- column's type, NULL, default and position are unchanged and refuses a comment it does not
-- know). Comment-only; the script is the record of the exact text.

ALTER TABLE `cases` MODIFY COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this case belongs to; NULL = the firm. Set by staff on the case, or STAMPED at creation from the booking view whose booking created the case (booking_views.brand_id, leads L1c); never derived at read time, and a lead a booking joins keeps its own. Read by sends about the case that have no appointment of their own, and offered as the brand of an appointment made on the case. No FK: brands are deactivated, never deleted', ALGORITHM=INSTANT;
