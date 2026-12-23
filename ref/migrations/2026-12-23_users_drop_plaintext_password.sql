-- 2026-12-23 — drop users.password (the legacy plaintext column)
--
-- users.password held each staff password as typed, beside its bcrypt hash
-- (password_hash). Nothing authenticated against it; the commit this record
-- landed with took it out of its four writers and its one reader
-- (routes/auth.password.js, routes/admin.users.js). Nothing else in the
-- schema names it (no trigger on users at all), and no stored definition does
-- (report SQL, workflow / sequence steps, trigger rules, scheduled jobs,
-- hooks, ingest rules, tools — swept live 2026-12-23).
--
-- APPLIED BY: node scripts/usersPasswordColumnDrop.js --apply
-- (one session: lock_wait_timeout = 5; asserts the column definition, that no
-- user holds a value there without a hash, that nothing else names it, and
-- that the backend which stops naming it is LIVE — backend first, then this,
-- because it is a drop; verifies after). Not for the SU console.
--
-- ALGORITHM=INPLACE, not INSTANT: an INSTANT drop is metadata only and leaves
-- the old values in the table's pages. INPLACE rebuilds the table, so the new
-- file never held them. Copies in backups, and in the binary log (which also
-- records the UPDATE's old values), age out on their own retention — 7 days
-- as configured 2026-12-23.

SET SESSION lock_wait_timeout = 5;
UPDATE `users` SET `password` = NULL WHERE `password` IS NOT NULL;
ALTER TABLE `users` DROP COLUMN `password`, ALGORITHM=INPLACE;

-- NO ROLLBACK OF VALUES, by design: the values are not kept anywhere.
-- Should old code ever need the column to EXIST again (it comes back empty,
-- where it stood, after allow_sms):
--
-- SET SESSION lock_wait_timeout = 5;
-- ALTER TABLE `users` ADD COLUMN `password` varchar(255) NULL AFTER `allow_sms`, ALGORITHM=INSTANT;
