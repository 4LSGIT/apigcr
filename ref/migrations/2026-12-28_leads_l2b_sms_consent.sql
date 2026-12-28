-- Leads L2b — text-message consent on a booking view: two nullable columns on
-- booking_views (the mode and the wording) and the comment of appts.appt_intake,
-- whose snapshot now also holds the consent wording as shown.
--
-- DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, THEN THE CODE.
--   1. node scripts/leadsL2bMigrate.js           (CHECK)
--   2. node scripts/leadsL2bMigrate.js --apply
--   3. land + deploy leads L2b
-- Deployed first, the code names the two booking_views columns in one place
-- that writes: every save of a booking view answers 500 until this has run.
-- Nothing else breaks — the public page reads the view with SELECT *, finds no
-- mode and books as before (no consent shown, none recorded).
--
-- Run it through the script, not the SU console: the script sets
-- lock_wait_timeout, reads the live state first, does only what is not done,
-- refuses a column of another shape, changes the comment only from the exact
-- text leads L2a wrote, verifies the result and may be run again.
-- The statements below are the script's own, byte for byte
-- (tests/leadsL2b.migrate.test.js compares the two).
--
-- ALGORITHM=INSTANT is written out: on MySQL 8.0.12+ (production is 8.4) a
-- nullable column added at the end of an InnoDB table, and a comment-only
-- MODIFY, are metadata-only changes — no copy, no rebuild, no row touched. A
-- server that cannot do it that way refuses the statement and changes nothing.
--
-- Every new column is NULL on every existing row, and NULL is "as before". No
-- index, no foreign key, no data written.
ALTER TABLE booking_views ADD COLUMN sms_consent_mode varchar(12) DEFAULT NULL COMMENT 'Leads L2b: text-message consent on this view''s public page. NULL = off (nothing shown, nothing recorded); notice = sms_consent_text is shown above the Book button, no checkbox; required = a checkbox with the wording that must be ticked, the booking is refused otherwise. App-validated (lib/bookingConsent.js MODES), not DB-enforced; a value that does not pass shows nothing and is alerted. With a mode, every booking stores the wording as shown in appts.appt_intake (consent) and writes one web_form opt-in to comm_consent_events for the contact''s own number, never for a number that is opted out', ALGORITHM=INSTANT;
ALTER TABLE booking_views ADD COLUMN sms_consent_text varchar(600) DEFAULT NULL COMMENT 'Leads L2b: the consent wording this view shows, plain TEXT, at most 600 characters; required when sms_consent_mode is set, kept when it is NULL. The firm''s own wording, approved by its attorney: the code supplies none. Shown as text only, never as markup. The public config sends it with the mode and nothing else', ALGORITHM=INSTANT;
ALTER TABLE appts MODIFY COLUMN appt_intake json DEFAULT NULL COMMENT 'Leads L2a + L2b: what the booking page asked and showed, AS SHOWN when this appointment was booked: {v, view_id, view_slug, questions: [{id, label, type, required, options?, answer}], typed_phone?, consent?}. A snapshot: never re-read from booking_views, never edited. typed_phone = the number typed by a visitor matched to the contact by email (not the contact''s). consent (L2b) = the view''s text-message consent as shown, the evidence: {mode notice | required, text, ticked? (required only), view_id, host, ip, user_agent, at (ISO, UTC)}; the ledger event is comm_consent_events source web_form. NULL = nothing to record: not booked on a public page, a page that asked nothing and showed no consent wording (and no such number), or before L2a; a reschedule successor has none. Visitor-typed TEXT and the firm''s wording: show as text only', ALGORITHM=INSTANT;
