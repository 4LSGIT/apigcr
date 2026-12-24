-- Applied by scripts/userSecretsCreate.js --apply (one connection, SET SESSION lock_wait_timeout = 5 first).
-- Staff credentials kept apart from the staff directory. The script ran twice: before the code that writes both
-- tables is deployed, and once more after it is live. The copy is the same statement each time; users was the authority
-- then. NOT to be run again: the app reads user_secrets now, and this copy would put old values over new ones.

CREATE TABLE user_secrets (
  user tinyint NOT NULL COMMENT 'users.user - whose credentials these are',
  password_hash varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'bcrypt hash of the password; NULL = none set, cannot sign in. Compared by bcrypt, never by SQL (the collation ignores case)',
  reset_token varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'password-reset bearer; 22-char base62 via lib/token, legacy 64-hex; _bin: case-sensitive. NULL = no link outstanding',
  reset_expires datetime DEFAULT NULL COMMENT 'UTC. The reset link works until then',
  PRIMARY KEY (user),
  KEY idx_reset_token (reset_token)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Staff credentials, kept apart from the staff directory (users). One row per users.user, written only through lib/userSecrets.js. No read-only or report account is to be granted it; the read-only endpoint refuses its name (lib/sqlGuard.js SECRET_TABLES)';

INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires)
SELECT u.user, u.password_hash, u.reset_token, u.reset_expires FROM users u
ON DUPLICATE KEY UPDATE password_hash = u.password_hash, reset_token = u.reset_token, reset_expires = u.reset_expires;

-- A row whose users row is gone: issued only when a count finds one (none expected: users are disabled, never deleted).
DELETE s FROM user_secrets s LEFT JOIN users u ON u.user = s.user WHERE u.user IS NULL;
