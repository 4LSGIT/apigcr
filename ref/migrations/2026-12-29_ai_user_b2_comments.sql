-- AI user B2 — seven schema COMMENTs brought in line with who a snippet opens
-- for (ref/MCP_OAUTH_DESIGN.md §14.11 and §14.12): mcp_snippets.user_id,
-- withdrawn_at and review_started_at, the table mcp_snippets, the table
-- mcp_snippet_openers and its owner_user_id, and mcp_grants.user_id.
-- user_id on a grant or a snippet may be an AI user (users.user_type = 2); a
-- snippet such a connection filed opens for the superuser who approved the
-- connection (mcp_grants.approved_by) and the people on that superuser's own
-- list, never for the AI user; a list's owner is always a person.
--
-- COMMENTS ONLY: no column definition, key, row, engine or collation changes.
-- ORDER: any — nothing reads a comment at run time.
--   1. node scripts/tenants.js migrate scripts/aiUserB2Comments.js           (CHECK, every tenant)
--   2. node scripts/tenants.js migrate scripts/aiUserB2Comments.js --apply
--      (one schema alone: node scripts/aiUserB2Comments.js [--database <schema>] [--apply])
--
-- Run it through the script, not the SU console: the script sets
-- lock_wait_timeout on its one connection, reads the live state first, sends
-- a MODIFY COLUMN only to a column that is exactly what the statement restates
-- (a MODIFY restates the whole column: what it leaves out is dropped),
-- rewrites only a comment that still is the old text, refuses one that is
-- neither text, reads each table back after its statement, and may be run
-- again. The statements below are the script's own, byte for byte
-- (tests/aiUserB2Comments.test.js compares the two).
--
-- The algorithm is written out. A column comment is a metadata-only change
-- (ALGORITHM=INSTANT). MySQL 8.4 refuses INSTANT for a table comment, which
-- is done in place with no table copy and no lock on reads or writes
-- (ALGORITHM=INPLACE, LOCK=NONE). A server that cannot do it that way refuses
-- the statement and changes nothing.
ALTER TABLE `mcp_snippets` MODIFY COLUMN `user_id` tinyint NOT NULL COMMENT 'users.user — the user the row is stored under: the user the filing connection acts as, a person or an AI user (users.user_type = 2). A person is the OWNER of the snippet: it opens for that person and for the people that person named (mcp_snippet_openers). An AI user never opens one: for its snippet the code and the routes take as owner the superuser who approved the filing connection (approved_by of the mcp_grants row that grant_id names, read at every read and never copied here); it opens for that superuser and for the people on that superuser''s own list. Where that grant is missing, is another user''s or names no approver, an AI user''s snippet opens for nobody (services/mcpSnippets.js openOwnerOf)', ALGORITHM=INSTANT;
ALTER TABLE `mcp_snippets` COMMENT = 'Snippet box (ref/MCP_OAUTH_DESIGN.md §13, §14.12): code a connected AI app filed, for people to read and run themselves under their own login. What was FILED never changes: an edit is a new row (replaces_id). After the INSERT only withdrawn_at and the review_* columns are written. A snippet filed by a person''s connection opens for that person (user_id) and the people that person named (mcp_snippet_openers). One filed by a connection that acts as an AI user (user_id is that AI user, users.user_type = 2) opens for the superuser who approved the connection (mcp_grants.approved_by) and the people that superuser named, never for the AI user. Sensitive tier (lib/sqlGuard)', ALGORITHM=INPLACE, LOCK=NONE;
ALTER TABLE `mcp_snippet_openers` COMMENT = 'Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6, §14.12): one row per person an owner has named. The owner is always a person: rows held under an AI user''s id name nobody. A named person may open, read and run, as themselves, the code that the owner''s AI connections filed (mcp_snippets.user_id = owner_user_id), and the code filed by a connection the owner approved for an AI user (mcp_snippets.user_id is that AI user; mcp_grants.approved_by of the filing grant = owner_user_id). A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner''s whole list at a time. Sensitive tier (lib/sqlGuard)', ALGORITHM=INPLACE, LOCK=NONE;
ALTER TABLE `mcp_grants` MODIFY COLUMN `user_id` tinyint NOT NULL COMMENT 'users.user — who this connection acts as: the staff member who approved it (approved_by is NULL), or an AI user (users.user_type = 2) for whom a superuser approved it (approved_by is that superuser). Every call re-reads that users row: a disabled user''s grant is dead at once', ALGORITHM=INSTANT;
ALTER TABLE `mcp_snippets` MODIFY COLUMN `withdrawn_at` datetime DEFAULT NULL COMMENT 'set once, when the filing connection withdraws it or the person it opens for discards it (UTC): the owner of a person''s snippet, or for an AI user''s snippet the superuser who approved its connection; never a person named on a list. A withdrawn snippet is never offered to run. With the review_* columns, the only columns written after the INSERT', ALGORITHM=INSTANT;
ALTER TABLE `mcp_snippets` MODIFY COLUMN `review_started_at` datetime DEFAULT NULL COMMENT 'when the latest review attempt was claimed (UTC). A pending row older than two minutes may be claimed again; also what the hourly limit counts: per person (user_id) for a person''s snippets, and for code an AI user''s connection filed per the superuser who approved that connection (mcp_grants.approved_by), apart from that superuser''s own snippets', ALGORITHM=INSTANT;
ALTER TABLE `mcp_snippet_openers` MODIFY COLUMN `owner_user_id` int NOT NULL COMMENT 'users.user — the person who named opener_user_id: the person whose AI connections filed the code, or who approved the connection of an AI user that filed it. Always a person, never an AI user. No foreign key', ALGORITHM=INSTANT;
