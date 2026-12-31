-- ref/migrations/2026-12-31_hosts_s12_adopted_at_comment.sql
--
-- hosts-s12. The comment of hosts.cf_adopted_at says the mark is also set on
-- a portal row attached as a custom hostname, not only on a public host the
-- app already served. Comment only: no type, key, position or row changes.
-- Applied by scripts/hostsS12AdoptedAtComment.js (CHECK by default, --apply),
-- per tenant schema; this file is the record of its statement.

ALTER TABLE `hosts` MODIFY COLUMN `cf_adopted_at` datetime DEFAULT NULL
  COMMENT 'UTC. Set when an ACTIVE row — a public host the app already served, or a portal row — was attached as a custom hostname (scripts/frontDoor.js hostname add --adopt), in the statement that writes cf_custom_hostname_id. While set, that script never switches the row off: hostname remove refuses it. Cleared, with the id, by hostname release. NULL = not adopted. Written and read by that script only: the app does not read it', ALGORITHM=INPLACE, LOCK=NONE;
