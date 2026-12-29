-- Message drafts D1 — the table mcp_drafts: one email or one text a connected
-- AI app files for the person it acts as, to read, change and send themselves
-- under their own login (ref/MCP_OAUTH_DESIGN.md §15). Filing sends nothing.
--
-- DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, ON EVERY TENANT SCHEMA, THEN THE CODE.
--   1. node scripts/tenants.js migrate scripts/mcpDraftsD1Migrate.js           (CHECK, every tenant)
--   2. node scripts/tenants.js migrate scripts/mcpDraftsD1Migrate.js --apply
--      (one schema alone: node scripts/mcpDraftsD1Migrate.js [--database <schema>] [--apply])
--   3. land + deploy message drafts D1
-- Deployed first, the code fails closed: the tool draft_message is offered
-- only while the setting mcp_drafts_enabled is '1' (no row = off), and with
-- the setting on and no table it answers "not set up" and writes nothing.
--
-- Run it through the script, not the SU console: the script sets
-- lock_wait_timeout (the foreign key takes a metadata lock on mcp_grants),
-- reads the live state first, refuses a table of another shape, verifies what
-- it created — the three CHECK constraints included — and may be run again.
-- The statement below is the script's own, byte for byte
-- (tests/mcpDraftsD1.migrate.test.js compares the two).
--
-- No DEFAULT CHARSET clause (ref/SCHEMA_CONVENTIONS.md): the table inherits
-- utf8mb4_general_ci. One foreign key, grant_id -> mcp_grants(id), as
-- mcp_snippets has; user_id, from_id and in_reply_to_message_fk hold ids
-- without one. The CHECK constraints are there because sql_mode is relaxed:
-- channel is exactly email or sms (compared as bytes), sent_at and
-- discarded_at are never both set, subject and in_reply_to_message_fk are
-- NULL on a text. sent_at, discarded_at and provider_message_id are written
-- by nothing yet: the view and Send are a later slice, and the columns are
-- made now so that slice needs no second migration.
CREATE TABLE mcp_drafts (
  id int NOT NULL AUTO_INCREMENT,
  grant_id int NOT NULL COMMENT 'mcp_grants.id of the connection that filed it. The filing limit (20 an hour) is counted per connection on this column and created_at. A draft whose connection has ended is kept, never deleted by a cascade',
  user_id tinyint NOT NULL COMMENT 'users.user — the PERSON the filing connection acts as, and the only one who may open, change, send or discard the draft. Taken from the connection, never from an argument. Never an AI user: such a connection files no draft',
  channel varchar(8) NOT NULL COMMENT 'email | sms, exactly (ck_mcp_drafts_channel compares bytes). Says what from_id and recipients hold',
  from_id int unsigned NOT NULL COMMENT 'what it is sent from: mailboxes.id when channel is email, phone_lines.id when sms. No foreign key. The person held Send access on it when the draft was filed; the send route asks again when it is sent',
  recipients json NOT NULL COMMENT 'who it goes to, in the shape the send route''s body takes. email: {"to": [address, …], "cc": [address, …]} — bare lower-case addresses, To and Cc together at most 5, no Bcc. sms: {"to": "2485550123"} — one US number, ten digits. What the AI named, unverified: show whose address or number each is before it is sent',
  subject varchar(500) DEFAULT NULL COMMENT 'email only (NULL on a text: ck_mcp_drafts_email_only): one line, never empty. For a reply filed without one, the subject the send route would write ("Re: …")',
  body mediumtext NOT NULL COMMENT 'the message as PLAIN TEXT, written by the AI: at most 200,000 characters for an email, 1,000 for a text (checked by the writer). Never HTML: render it as text and send it as text (body_text / message), whatever it looks like',
  in_reply_to_message_fk bigint unsigned DEFAULT NULL COMMENT 'email only (NULL on a text): mail_messages.id of the stored message this answers, as POST /api/mail/send names it. No foreign key. The person could read that message when the draft was filed; the send route asks again',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when it was filed (UTC)',
  sent_at datetime DEFAULT NULL COMMENT 'set once, when the person sent it (UTC). NULL at filing. Never set together with discarded_at (ck_mcp_drafts_one_end)',
  discarded_at datetime DEFAULT NULL COMMENT 'set once, when the person discarded it or it was removed unsent (UTC). NULL at filing. Never set together with sent_at (ck_mcp_drafts_one_end)',
  provider_message_id varchar(512) DEFAULT NULL COMMENT 'what was sent, as the send route answered: provider_message_id of POST /api/mail/send, or the provider''s id of the text. NULL until sent, and NULL when the route gave none. A reference for a person to trace, never compared',
  PRIMARY KEY (id),
  KEY idx_mcp_drafts_user (user_id, created_at),
  KEY idx_mcp_drafts_grant (grant_id, created_at),
  CONSTRAINT fk_mcp_drafts_grant FOREIGN KEY (grant_id) REFERENCES mcp_grants (id),
  CONSTRAINT ck_mcp_drafts_channel CHECK (CAST(channel AS CHAR CHARACTER SET binary) IN ('email', 'sms')),
  CONSTRAINT ck_mcp_drafts_one_end CHECK (sent_at IS NULL OR discarded_at IS NULL),
  CONSTRAINT ck_mcp_drafts_email_only CHECK (channel = 'email' OR (subject IS NULL AND in_reply_to_message_fk IS NULL))
) ENGINE=InnoDB COMMENT='Message drafts (ref/MCP_OAUTH_DESIGN.md §15): ONE email or ONE text a connected AI app filed for the person it acts as, to read, change and send themselves under their own login. Filing sends nothing and nothing here is ever sent by the server on its own. Only the person (user_id) may open one. A row is sent once or discarded once, never both. Holds message text and recipients, never a secret. Sensitive tier (lib/sqlGuard)';
