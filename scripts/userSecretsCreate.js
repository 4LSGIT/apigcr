#!/usr/bin/env node
// scripts/userSecretsCreate.js
//
/**
 * RETIRED: its job is over, and it refuses every call. It created user_secrets
 * — a staff member's password hash and emailed reset link, one row per
 * users.user — and filled it from `users` (2026-12-24). The SQL it ran is
 * recorded in ref/migrations/2026-12-24_user_secrets_create.sql. The app reads
 * and writes user_secrets alone (lib/userSecrets.js), and
 * scripts/usersCredentialColumnsDrop.js checks that everyone has a row before
 * it takes the three columns out of `users`.
 *
 * Kept as the record of its run; tests build the table from DDL.
 */
'use strict';

const TABLE = 'user_secrets';
// As applied; tests build the table from it.
const DDL = `CREATE TABLE ${TABLE} (
  user tinyint NOT NULL COMMENT 'users.user - whose credentials these are',
  password_hash varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'bcrypt hash of the password; NULL = none set, cannot sign in. Compared by bcrypt, never by SQL (the collation ignores case)',
  reset_token varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'password-reset bearer; 22-char base62 via lib/token, legacy 64-hex; _bin: case-sensitive. NULL = no link outstanding',
  reset_expires datetime DEFAULT NULL COMMENT 'UTC. The reset link works until then',
  PRIMARY KEY (user),
  KEY idx_reset_token (reset_token)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Staff credentials, kept apart from the staff directory (users). One row per users.user, written only through lib/userSecrets.js. No read-only or report account is to be granted it; the read-only endpoint refuses its name (lib/sqlGuard.js SECRET_TABLES)'`;

const REFUSED = `NO-GO — this script is retired, nothing was read or written: ${TABLE} is live and is the only home of staff credentials (lib/userSecrets.js).`;

module.exports = { TABLE, DDL, REFUSED };

if (require.main === module) {          // nothing here connects
  console.log(REFUSED);
  process.exitCode = 1;
}
