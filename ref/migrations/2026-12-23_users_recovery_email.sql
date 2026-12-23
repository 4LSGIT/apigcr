-- Applied by scripts/usersRecoveryEmailAdd.js --apply (one connection, SET SESSION lock_wait_timeout = 5 first).
-- MCP OAuth P1a-3b: where a forgotten-password link is mailed when set; NULL = users.email.

-- 1. As first applied (2026-12-23):
ALTER TABLE users
  ADD COLUMN recovery_email varchar(254) NULL DEFAULT NULL COMMENT 'Where this person''s forgotten-password link is mailed when set (lib/resetAddress.js); NULL = it goes to email. One plain address, lower-cased, never one YisraCase itself reads (a firm domain or a mailbox domain) - app-validated. Written only by POST /api/auth/recovery-email, with the person''s own password. Not a contact address: nothing else is ever sent here' AFTER email,
  ALGORITHM=INSTANT;

-- 2. The comment corrected the same day (comment-only; a fresh database gets this comment from the ADD):
ALTER TABLE users
  MODIFY COLUMN recovery_email varchar(254) NULL DEFAULT NULL COMMENT 'Where this person''s forgotten-password link is mailed when set (lib/resetAddress.js); NULL = it goes to email. One plain address, lower-cased. Refused at write time when YisraCase itself reads it (a firm domain or a mailbox domain) - app-validated, not re-checked later. Written only by POST /api/auth/recovery-email, with the person''s own password. Not a contact address: besides the reset link, only the notice that it was changed or removed is sent here',
  ALGORITHM=INSTANT;
