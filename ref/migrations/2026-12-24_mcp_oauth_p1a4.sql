-- 2026-12-24 — MCP OAuth connector, P1a-4a: the sweep's job row and one column comment
--
-- ref/MCP_OAUTH_DESIGN.md §12 (P1a-4a).
--
-- APPLIED BY: node scripts/mcpOauthP1a4Migrate.js --apply
-- (one session; CHECK by default; resumable; run AFTER the P1a-4a backend is
-- live — the script refuses until the live commit registers the internal
-- function mcp_oauth_sweep, because a job row naming a function the backend
-- does not have fails at its first tick and pages IT). This file is the
-- record; the script holds the statements (tests/mcpOauthP1a4.mysql.test.js
-- runs it on a real engine).
--
-- 1. Comment only: the definition of mcp_tokens.successor_enc is restated
--    exactly. The first comment said the ciphertext is 'kept at most 60 s';
--    it is USABLE for 60 s and can sit longer, until the daily sweep.

ALTER TABLE mcp_tokens
  MODIFY COLUMN successor_enc text COLLATE utf8mb4_general_ci NULL COMMENT 'kind=refresh, spent: the pair issued in its place, ENCv1 ciphertext (lib/credentialCrypto), USABLE for 60 s (successor_until) so a lost response can be answered again. Cleared when the successor is used, when the grant is revoked, at the grant''s next refresh after the window, or by the daily sweep an hour after it. The ONLY token material stored anywhere, and never in clear',
  ALGORITHM=INSTANT;

-- 2. The daily sweep (services/mcpOauthSweep.js), 07:20 UTC. One attempt:
--    tomorrow's run is the retry. Inserted under GET_LOCK, only when no row
--    carries the idempotency_key (the column has no unique index).

INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, description, data, recurrence_rule, max_attempts, backoff_seconds, idempotency_key)
VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1,
  'MCP OAuth Sweep',
  'Daily cleanup of dead AI-connector token rows: expired access tokens and unused codes, the tokens of connections ended over 30 days ago, declined sign-in requests, and token ciphertext past its 60-second use. Never deletes a spent code or refresh token of a live connection (services/mcpOauthSweep.js).',
  '{"type": "internal_function", "params": {}, "function_name": "mcp_oauth_sweep"}',
  '20 7 * * *', 1, 300, 'mcp_oauth_sweep');
