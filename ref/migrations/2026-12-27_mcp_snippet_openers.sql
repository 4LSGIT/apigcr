-- Snippet box S4 — the people an owner has named to open, read and run the
-- code their AI connections file (ref/MCP_OAUTH_DESIGN.md §13.6).
--
-- DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, THEN THE CODE.
--   1. node scripts/mcpSnippetOpenersS4Migrate.js           (CHECK)
--   2. node scripts/mcpSnippetOpenersS4Migrate.js --apply
--   3. land + deploy S4
-- Deployed first, the code fails closed: with no table nobody is named, every
-- snippet is its owner's alone, and saving a list answers 503.
--
-- Run it through the script, not the SU console: the script reads the live
-- state first, refuses a table of another shape, verifies what it created and
-- may be run again. The statement below is the script's own, byte for byte
-- (tests/codeBoxSnippetOpeners.test.js compares the two).
--
-- No DEFAULT CHARSET clause (ref/SCHEMA_CONVENTIONS.md): the table inherits
-- utf8mb4_general_ci and has no text column. No foreign key, as
-- mcp_snippets.user_id has none.
CREATE TABLE mcp_snippet_openers (
  owner_user_id int NOT NULL COMMENT 'users.user — the person whose AI connections filed the code, and who named opener_user_id. No foreign key',
  opener_user_id int NOT NULL COMMENT 'users.user — the person named. Never the owner. Counts only while this person is active staff (user_auth authorized…, user_type not 0), asked at every read. No foreign key',
  added_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the owner last saved a list that holds this person (UTC). Saving replaces every row of the owner, so it is the time of the last save, not of the first naming',
  PRIMARY KEY (owner_user_id, opener_user_id)
) ENGINE=InnoDB COMMENT='Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6): one row per person an owner has named. A named person may open, read and run, as themselves, the code that the owner''s AI connections filed (mcp_snippets.user_id = owner_user_id). A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner''s whole list at a time. Sensitive tier (lib/sqlGuard)';
