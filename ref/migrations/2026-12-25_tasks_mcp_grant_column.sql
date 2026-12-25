-- MCP OAuth P1d — AI-connection tasks: tasks.task_mcp_grant_id.
--
-- ┌──────────────────────────────────────────────────────────────────────────┐
-- │ DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, THEN THE CODE.               │
-- │   1. node scripts/tasksMcpGrantColumn.js           (CHECK)               │
-- │   2. node scripts/tasksMcpGrantColumn.js --apply                         │
-- │   3. land + deploy P1d                                                   │
-- │ A connection's task tools name task_mcp_grant_id. Deployed first, every │
-- │ one of them answers "not set up yet" — CLOSED, nothing written — until  │
-- │ the column exists (proven on the 8.4 twin, tests/mcpActTools.mysql.test.js). │
-- │ Every OTHER task path is untouched on either schema: createTask names    │
-- │ the column only for a connection's task.                                 │
-- └──────────────────────────────────────────────────────────────────────────┘
--
-- `tasks` is HOT. Both statements are online and say so — MySQL refuses
-- rather than fall back to a copy: the column is INSTANT (metadata only), the
-- index INPLACE with LOCK=NONE (reads and writes continue). Run through the
-- script, not the SU console: it sets lock_wait_timeout low on its own
-- connection, refuses a pre-existing column / index of another shape,
-- verifies, and resumes.
--
-- No foreign key to mcp_grants, deliberately (as task_session_key_id has none
-- to readonly_api_keys): an FK adds a parent-row lookup and shared lock to
-- every such INSERT on this hot table, and ownership needs only equality; a
-- grant row is never deleted and InnoDB never reuses an id.
ALTER TABLE `tasks`
  ADD COLUMN `task_mcp_grant_id` int NULL DEFAULT NULL
  COMMENT 'AI-connection tasks (MCP OAuth P1d): NULL = not created through an AI connection; else mcp_grants.id of the connection it was created through. The person that connection acts as (mcp_grants.user_id) alone may manage it through the task tools of a connection. Ownership lives HERE, never in task_source (free text). Written once, at the INSERT; no route changes it. No FK: hot table; grant ids are never reused.'
  AFTER `task_session_key_id`,
  ALGORITHM=INSTANT;

ALTER TABLE `tasks`
  ADD INDEX `idx_tasks_mcp_grant` (`task_mcp_grant_id`, `task_date`),
  ALGORITHM=INPLACE, LOCK=NONE;

-- Session check afterwards (readonly SQL; expect 0 — no such task exists until P1d deploys):
--   SELECT COUNT(*) FROM tasks WHERE task_mcp_grant_id IS NOT NULL;
