// tests/helpers/usersLegacyColumns.js
//
// users.password_hash, reset_token and reset_expires, frozen as they stood on
// 2026-12-24 with the index on reset_token. The app keeps credentials in
// user_secrets (lib/userSecrets.js) and the three leave `users`
// (ref/plans.md); ref/database.sql stops having them the day they do. A
// real-engine twin that needs the table of before, or of after, says which,
// and passes over either dump.
//
//   await withLegacyColumns(q);      // q(sql, params) → rows
//   await withoutLegacyColumns(q);
'use strict';

const LEGACY = {
  password_hash: 'varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL AFTER `task_remind_freq`',
  reset_token: "varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'password-reset bearer; 22-char base62 via lib/token, legacy 64-hex; _bin: case-sensitive' AFTER `password_version`",
  reset_expires: 'datetime DEFAULT NULL AFTER `reset_token`',
};

const there = async (q) => (await q("SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'")).map((r) => r.c);

async function withLegacyColumns(q) {
  const have = await there(q);
  for (const [name, def] of Object.entries(LEGACY)) if (!have.includes(name)) await q(`ALTER TABLE \`users\` ADD COLUMN \`${name}\` ${def}`);
  const idx = await q("SELECT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND INDEX_NAME = 'idx_reset_token'");
  if (!idx.length) await q('ALTER TABLE `users` ADD KEY `idx_reset_token` (`reset_token`)');
}

async function withoutLegacyColumns(q) {
  const have = await there(q);
  const gone = Object.keys(LEGACY).filter((c) => have.includes(c));
  if (gone.length) await q(`ALTER TABLE \`users\` ${gone.map((c) => `DROP COLUMN \`${c}\``).join(', ')}`);
}

module.exports = { withLegacyColumns, withoutLegacyColumns, LEGACY };
