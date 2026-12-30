-- "From your AI", slice A — the table mcp_item_notices: what one person was
-- told about, and said about, one item a connected AI app filed for them (a
-- filed snippet or a message draft): when they were first told it arrived and
-- whether they flagged it, and when IT was alerted of that flag
-- (ref/MCP_OAUTH_DESIGN.md §16). Ids and times only.
--
-- DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, ON EVERY TENANT SCHEMA.
--   1. node scripts/tenants.js migrate scripts/mcpItemNoticesMigrate.js           (CHECK, every tenant)
--   2. node scripts/tenants.js migrate scripts/mcpItemNoticesMigrate.js --apply
--      (one schema alone: node scripts/mcpItemNoticesMigrate.js [--database <schema>] [--apply])
-- Deployed first, the code fails quiet: with no table nothing is remembered as
-- noticed, GET /api/ai-inbox/new answers nothing new, POST /api/ai-inbox/noticed
-- writes nothing and POST /api/ai-inbox/flag answers 503. No page calls these
-- routes yet.
--
-- Run it through the script, not the SU console: the script sets
-- lock_wait_timeout, reads the live state first, refuses a table of another
-- shape, verifies what it created — the three CHECK constraints included — and
-- may be run again. No foreign key: item_id names a row of one of two tables.
-- The statement below is the script's own, byte for byte
-- (tests/mcpItemNotices.migrate.test.js compares the two).
--
CREATE TABLE mcp_item_notices (
  user_id tinyint NOT NULL COMMENT 'users.user — the PERSON this row is about: the one who was told, and who flagged. The signed-in caller''s own id, never a value from a request. Not always the item''s owner: a filed snippet also opens for the people its owner named, and each of them has a row of their own',
  kind varchar(8) NOT NULL COMMENT 'snippet | draft, exactly (ck_mcp_item_notices_kind compares bytes). Says which table item_id names: mcp_snippets or mcp_drafts',
  item_id int NOT NULL COMMENT 'mcp_snippets.id when kind is snippet, mcp_drafts.id when draft. No foreign key. Written only for an item that was waiting for this person at that moment; the row stays when the item is later discarded, sent or closed to them',
  noticed_at datetime DEFAULT NULL COMMENT 'when this person was first told the item arrived (UTC): set once and never changed. NULL: not told yet — the item is NEW to them and is offered once more by GET /api/ai-inbox/new',
  flagged_at datetime DEFAULT NULL COMMENT 'when this person flagged the item (UTC): set once, with flag_reason (ck_mcp_item_notices_flag), and never changed. NULL: not flagged. A flag alerts IT once and discards the item where this person may discard it',
  flag_reason varchar(16) DEFAULT NULL COMMENT 'why it was flagged, exactly one of (ck_mcp_item_notices_reason compares bytes): not_asked = I did not ask for this | wrong = it is wrong or misleading | other. NULL unless flagged_at is set. A word the person picked, never free text',
  alerted_at datetime DEFAULT NULL COMMENT 'when the alert to IT about this flag was recorded as raised (UTC): written after its row was found stored in system_alerts, the first time kept. NULL while flagged_at is set: no alert was stored, or the look for it failed or gave no answer in time — the same person flagging the item again then raises it once more; nothing else writes it. NULL when not flagged',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the row was first written (UTC)',
  PRIMARY KEY (user_id, kind, item_id),
  CONSTRAINT ck_mcp_item_notices_kind CHECK (CAST(kind AS CHAR CHARACTER SET binary) IN ('snippet', 'draft')),
  CONSTRAINT ck_mcp_item_notices_reason CHECK (flag_reason IS NULL OR CAST(flag_reason AS CHAR CHARACTER SET binary) IN ('not_asked', 'wrong', 'other')),
  CONSTRAINT ck_mcp_item_notices_flag CHECK ((flagged_at IS NULL) = (flag_reason IS NULL))
) ENGINE=InnoDB COMMENT='"From your AI" (ref/MCP_OAUTH_DESIGN.md §16): one row per person and item a connected AI app filed that the person may open — a filed snippet (mcp_snippets) or a message draft (mcp_drafts). It holds when that person was first told the item arrived, whether they flagged it, and when IT was alerted of that flag. Ids and times only: no code, no message text, no recipient, never a secret. No foreign key: item_id names a row of one of two tables, by kind. A row is written by services/aiInbox.js only, and never deleted';
