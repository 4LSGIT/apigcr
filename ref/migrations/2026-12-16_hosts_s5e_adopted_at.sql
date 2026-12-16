-- hosts-routes S5e — the mark of an ADOPTED host: a host the app already served (an active row)
-- that scripts/frontDoor.js `hostname add --adopt` attached to the platform as a client hostname.
-- Set in the statement that writes cf_custom_hostname_id; while it is set that script never
-- switches the row off (`hostname remove` refuses it); `hostname release` clears it with the id.
-- No code of the app reads it: lib/publicHosts.js selects named columns.
-- Applied by scripts/hostsS5eAdoptedAt.js --apply (CHECK by default; resumable; it needs S5b's
-- cf_custom_hostname_id first, and asserts that every other column's shape, collation, position
-- and comment, the keys and the rows are unchanged, and that every row's new column is NULL).
-- The script is the record of the exact text. ALGORITHM=INSTANT (a nullable ADD, last): a
-- statement that would rebuild the table is refused, not run.

ALTER TABLE `hosts` ADD COLUMN `cf_adopted_at` datetime DEFAULT NULL
  COMMENT 'UTC. Set when a host the app already served (an active row) was attached as a client hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it', ALGORITHM=INSTANT;
