-- hosts-routes — the TABLE comment of `hosts`, which named the SU db console as the rows' writer.
-- The rows are written by scripts/frontDoor.js (host / hostname stages), with the name's row in
-- the tenant registry in the same transaction (hosts-s8).
-- Applied by scripts/hostsTableCommentWriter.js --apply (CHECK by default; it asserts the engine,
-- collation, every column and its comment, the keys and the rows are unchanged).
-- Comment-only; the script is the record of the exact text.

ALTER TABLE `hosts` COMMENT = 'The host names the firm answers on (lib/publicHosts.js is the one reader). Which hosts are public is a security boundary: authored page HTML serves only on a public host, never on the app host that holds the staff login. Rows are written by scripts/frontDoor.js (its host and hostname stages), which writes the name''s row in the tenant registry in the same transaction; a row changed in the SU db console does not reach the registry (the script''s check stage shows the difference). The app picks a change up within 60 s.';
