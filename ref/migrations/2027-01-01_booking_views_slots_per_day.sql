-- Booking pages: how many of a day's open times the page shows.
-- Applied by scripts/bookingSlotsPerDayColumn.js, on every tenant through
-- scripts/tenants.js migrate. Recorded here; run the script, not this.

ALTER TABLE booking_views
  ADD COLUMN slots_per_day smallint unsigned NULL DEFAULT NULL COMMENT 'How many of the open times of a day the public booking page shows, 1-100; NULL = all. Display only, not a cap on bookings: a booked time is replaced by another open one, and the booking accepts any open time (lib/bookingSlotPick.js). App-validated, not DB-enforced' AFTER granularity_min,
  ALGORITHM=INSTANT;
