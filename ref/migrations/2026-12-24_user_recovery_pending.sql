-- Applied by scripts/userRecoveryPendingCreate.js --apply (one connection, SET SESSION lock_wait_timeout = 5 first).
-- A recovery address asked for and not yet confirmed: it reaches users.recovery_email only when the code mailed to it is entered (routes/auth.recovery.js).

CREATE TABLE user_recovery_pending (
  user tinyint NOT NULL COMMENT 'users.user - whose request this is. One live request per person: a new one replaces it',
  address varchar(254) NOT NULL COMMENT 'The address asked for: one plain address, lower-cased, judged outside firm mail when asked for and again when confirmed',
  code_hash char(64) NOT NULL COMMENT 'SHA-256 of the mailed code (bound to the user id); the code itself is never stored',
  tries tinyint unsigned NOT NULL DEFAULT 0 COMMENT 'Codes tried against this request; at 5 it is dead (counted before the code is compared)',
  expires_at datetime NOT NULL COMMENT 'UTC. The code works until then (60 minutes from the request)',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC. When the request was last made',
  PRIMARY KEY (user)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='A recovery address asked for and not yet confirmed (routes/auth.recovery.js). Only that route acts on it: until the code is entered, users.recovery_email is unchanged. The row is deleted when confirmed, withdrawn or replaced';
