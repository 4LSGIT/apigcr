-- 2026-12-25 — MCP OAuth connector, P1c-2: readonly_query_log can record a connection
--
-- ref/MCP_OAUTH_DESIGN.md §8, §12 (P1c-2).
--
-- APPLIED BY: node scripts/readonlyQueryLogGrant.js --apply
-- (one session, lock_wait_timeout 5 first; CHECK by default; resumable; it
-- asserts the live shape before writing and proves the end state with three
-- INSERTs in a transaction it rolls back). This file is the record; the
-- script holds the statement (tests/readonlyQueryLogGrant.test.js pins that
-- the two are the same text; tests/devToolsP1c2.mysql.test.js runs it on a
-- real engine).
--
-- WHEN: before the backend that lets a connection use the developer tools.
-- Safe on either side of the P1c-2 backend: a session key INSERT names its
-- columns and never names grant_id.
--
-- One statement, in place (a NULL-ability change is not INSTANT), reads and
-- writes going on while it runs:
--   1. api_key_id NOT NULL -> NULL, with a comment. fk_rqlog_key stays.
--   2. grant_id: mcp_grants.id, int like it. No foreign key (a log, as
--      mcp_call_log.grant_id).
--   3. idx_grant_time, the twin of idx_key_time.
--   4. sensitive_key: the comment alone (it said "the session key").
--
-- NO CHECK CONSTRAINT says "exactly one of api_key_id / grant_id". On MySQL
-- 8.4 an enforced CHECK can only be added with ALGORITHM=COPY, which blocks
-- every write to the table for a full copy. The rule is kept by the one
-- writer of the table, services/devTools/queryLog.js.

ALTER TABLE readonly_query_log
  MODIFY COLUMN api_key_id int NULL COMMENT 'readonly_api_keys.id: the session key that made the call. NULL when a connection made it (grant_id). The code writes exactly one of the two (services/devTools/queryLog.js); no CHECK constraint',
  ADD COLUMN grant_id int NULL COMMENT 'mcp_grants.id: the AI connection that made the call (MCP OAuth). NULL for a session key (api_key_id). No foreign key: a log, as mcp_call_log.grant_id' AFTER api_key_id,
  ADD KEY idx_grant_time (grant_id, created_at),
  MODIFY COLUMN sensitive_key tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = the caller could read the sensitive tables: a session key holding sql.ro.sensitive (access SEC-3), or a connection allowed them',
  ALGORITHM=INPLACE, LOCK=NONE;
