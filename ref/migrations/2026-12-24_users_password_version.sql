-- users.password_version + the app_settings_versions table comment.
-- Applied by scripts/usersPasswordVersionAdd.js --apply (one connection, lock_wait_timeout 5); recorded here.
-- Do not paste into the SU console: no session setting reaches a statement there.

ALTER TABLE users
  ADD COLUMN password_version int unsigned NOT NULL DEFAULT 0 COMMENT 'Which password this person has: 0 until it first changes after the column was added (2026-12-24), +1 in the SAME statement that writes a new password_hash - services/mcpOauthTokens.replacePassword, the only writer of a new hash on an existing user (a change, an emailed reset, an admin set) - and when disabling an account clears the hash. Sign-in and the superuser step-up read it with the hash and carry it in their token (pwv); the AI-app consent approves only when the token''s equals this, read under a share lock. A counter, not a time: a sign-in racing a change is signed after it. Never shown to staff (USER_STRIP)' AFTER password_hash,
  ALGORITHM=INSTANT;

ALTER TABLE app_settings_versions COMMENT = 'Change history of app_settings values: one row per value change made through routes/api.appSettings.js (PUT, POST create, restore), services/closedDaysService.js save (Availability Manager) or services/mcpOauthService.js writeSetting (the AI connections page), written in the same transaction as the change; none when a save left the value unchanged. Never holds a secret: those writers never write one. Writes made elsewhere (automation set_setting / update_db, runtime state, key rotation, the SU db console) are not recorded.';
