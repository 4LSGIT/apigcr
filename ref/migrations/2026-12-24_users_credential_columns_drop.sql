-- 2026-12-24 - drop users.password_hash, users.reset_token, users.reset_expires
--
-- Staff credentials live in user_secrets (ref/migrations/2026-12-24_user_secrets_create.sql,
-- lib/userSecrets.js); the app no longer names the three on users. The index
-- idx_reset_token goes with its column. The second statement corrects the
-- comment on users.password_version and changes nothing else.
--
-- APPLIED BY: node scripts/usersCredentialColumnsDrop.js --apply
-- (one session: lock_wait_timeout = 5; asserts the three definitions, that every
-- user has a user_secrets row, that no trigger, view, routine, event, generated
-- column, CHECK, foreign key, other index or stored definition names them, that
-- its account may see all of those, and that the code which stopped naming them is LIVE - code first, then this,
-- because it is a drop; verifies after). Not for the SU console.
--
-- THE ACCOUNT must show, in SHOW GRANTS, ALL PRIVILEGES (or SELECT, SHOW VIEW,
-- TRIGGER, EVENT and one that lists routines) ON *.*, ON `db`.*, or ON `db`.*
-- with every underscore escaped. Held only through a role, or by a grant on any
-- other pattern, or by two schema grants that both fit: NO-GO, by design.
--
-- ALGORITHM=INPLACE, not INSTANT: it rebuilds the table, so the old values do
-- not stay in its pages.

SET SESSION lock_wait_timeout = 5;
ALTER TABLE `users` DROP COLUMN `password_hash`, DROP COLUMN `reset_token`, DROP COLUMN `reset_expires`, ALGORITHM=INPLACE;
ALTER TABLE `users` MODIFY COLUMN `password_version` int unsigned NOT NULL DEFAULT 0 COMMENT 'Which password this person has: 0 until it first changes after the column was added (2026-12-24), +1 with every new password (a change, an emailed reset, an admin set) and when disabling an account clears it - in the SAME transaction that writes user_secrets.password_hash, by lib/userSecrets.js alone, this row locked first. Sign-in and the superuser step-up read it together with the hash, in one statement, and carry it in their token (pwv); the AI-app consent approves only when the token''s equals this, read under a share lock. A counter, not a time: a sign-in racing a change is signed after it. Never shown to staff (USER_STRIP)', ALGORITHM=INSTANT;

-- NO ROLLBACK OF VALUES, by design. After this no build from before the code
-- that stopped naming the columns can serve. Should the columns ever have to
-- EXIST again (they come back empty): tests/helpers/usersLegacyColumns.js holds
-- the three definitions and the index.
