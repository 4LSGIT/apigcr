// lib/userSecrets.js
//
// A staff member's credentials — the password hash and an emailed reset link —
// are being moved out of the staff directory (`users`) into a table of their
// own, `user_secrets` (one row per users.user; scripts/userSecretsCreate.js).
//
// The app writes that table from here and nowhere else. During the move
// `users` is the authority and user_secrets is kept equal to it; the reads
// move next (ref/plans.md).
//
// LOCK ORDER, everywhere: the users row first, then the user_secrets row.
//
// THE RULE: a statement that creates a users row, or sets password_hash,
// reset_token or reset_expires on one, runs in a transaction with
// syncUserSecrets after it on the same connection, and nothing swallows its
// failure: both tables change, or neither. Held by
// tests/userSecrets.sweep.test.js.
'use strict';

const SECRET_COLUMNS = Object.freeze(['password_hash', 'reset_token', 'reset_expires']);

// Copied by the engine from the row as it stands, not from values the caller
// passes: the two tables cannot be handed different values, and the statement
// reads the users row under a lock, so of two writers racing, whichever copies
// last copies the row both have finished with. A missing row is created.
const SYNC_SQL =
  'INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) '
  + 'SELECT u.user, u.password_hash, u.reset_token, u.reset_expires FROM users u WHERE u.user = ? '
  + 'ON DUPLICATE KEY UPDATE password_hash = u.password_hash, reset_token = u.reset_token, reset_expires = u.reset_expires';

/**
 * syncUserSecrets(conn, userId) — make the person's user_secrets row equal to
 * their users row. conn: the connection of the transaction that wrote users.
 * Throws when it cannot; the caller lets that undo the write and fail the request.
 */
async function syncUserSecrets(conn, userId) {
  if (!Number.isInteger(userId) || userId < 0) throw new Error('syncUserSecrets: a user id is required');
  await conn.query(SYNC_SQL, [userId]);
}

module.exports = { syncUserSecrets, SYNC_SQL, SECRET_COLUMNS };
