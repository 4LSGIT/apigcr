-- 2026-12-23 — MCP OAuth connector, P1a-1: the six mcp_* tables
--
-- ref/MCP_OAUTH_DESIGN.md §8. Nothing reads or writes them yet: P1a-2 adds the
-- routes, dark behind the mcp_oauth_enabled setting (absent = off).
--
-- APPLIED BY: node scripts/mcpOauthP1a1Migrate.js --apply
-- (one session; CHECK by default; each CREATE is verified against this file —
-- columns, types, defaults, collations, comments, keys, foreign keys — and a
-- stopped run resumes). The script reads the statements, comments included,
-- from this file, so the file and the applied schema cannot differ.
--
-- Conventions (ref/SCHEMA_CONVENTIONS.md): tables inherit utf8mb4_general_ci
-- (no DEFAULT CHARSET clause); opaque case-sensitive values — token hashes,
-- client-id URLs, return addresses, resources, PKCE challenges, state — are column-level
-- utf8mb4_bin. Times are UTC. No table here has a foreign key to a table that
-- existed before this file, so creating them takes no lock on live tables.
-- user_id columns hold users.user without a foreign key (users are disabled,
-- never deleted).

CREATE TABLE IF NOT EXISTS mcp_clients (
  id int NOT NULL AUTO_INCREMENT,
  client_id varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the client''s id: the HTTPS URL of its metadata document, exactly as presented. utf8mb4_bin: a URL path is case-sensitive. A longer id is REFUSED by the writer, never stored cut (sql_mode is not strict: two ids sharing 500 chars would become one client)',
  client_name varchar(200) DEFAULT NULL COMMENT 'the name the client gives itself in its document — UNVERIFIED; show it as such, never as proof of who is asking',
  redirect_uris json NOT NULL COMMENT 'the return addresses listed in the document when last fetched (array of strings). A request is honoured only when its address is here AND on the approved list',
  fetched_at datetime NOT NULL COMMENT 'when the document was last fetched (UTC)',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_mcp_clients_client_id (client_id)
) ENGINE=InnoDB COMMENT='MCP OAuth: client metadata documents fetched for /oauth/authorize (ref/MCP_OAUTH_DESIGN.md §7.4). One row per client id';

CREATE TABLE IF NOT EXISTS mcp_auth_requests (
  id int NOT NULL AUTO_INCREMENT,
  request_hash char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the 22-char request id the browser carries to the consent pane; the id itself is never stored',
  mcp_client_id int NOT NULL,
  redirect_uri varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the exact return address presented and verified; the code goes here and nowhere else. Over 500 chars is refused, never stored cut',
  code_challenge varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'PKCE S256 challenge: exactly 43 base64url chars, anything else is refused. The only method accepted',
  resource varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the resource the client asked a token for, e.g. https://app.4lsg.com/mcp — compared exactly (utf8mb4_bin); longer is refused',
  scope varchar(255) NOT NULL DEFAULT '' COMMENT 'what the client ASKED for, space-separated; longer is refused. The ticks on the consent pane decide what is granted, not this',
  state varchar(2048) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'the client''s opaque state, returned unchanged with the code. Over 2048 chars is refused: a cut state breaks the client''s own forgery check',
  host varchar(255) NOT NULL COMMENT 'the app host the request arrived on',
  request_ip varchar(64) DEFAULT NULL,
  user_agent varchar(255) DEFAULT NULL,
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at datetime NOT NULL COMMENT 'created_at + 10 minutes (UTC)',
  used_at datetime DEFAULT NULL COMMENT 'set once, by the consent that spends it — approve or decline. Single use: a second consent on a used row is refused',
  outcome varchar(16) DEFAULT NULL COMMENT 'approved | declined; NULL while pending or expired unused',
  user_id tinyint DEFAULT NULL COMMENT 'users.user of the staff member who answered the consent pane',
  PRIMARY KEY (id),
  UNIQUE KEY uk_mcp_auth_requests_hash (request_hash),
  KEY idx_mcp_auth_requests_expires (expires_at),
  KEY idx_mcp_auth_requests_client (mcp_client_id),
  CONSTRAINT fk_mcp_auth_requests_client FOREIGN KEY (mcp_client_id) REFERENCES mcp_clients (id)
) ENGINE=InnoDB COMMENT='MCP OAuth: /oauth/authorize requests awaiting consent in the shell (§7.2). An APPROVED row is kept while its grant exists (mcp_grants.auth_request_id points here); only unanswered and declined rows may be swept. Denied to every session key (lib/sqlGuard SECRET_TABLES)';

CREATE TABLE IF NOT EXISTS mcp_grants (
  id int NOT NULL AUTO_INCREMENT,
  user_id tinyint NOT NULL COMMENT 'users.user — the staff member this connection acts as. Every call re-reads that users row: a disabled user''s grant is dead at once',
  mcp_client_id int NOT NULL,
  auth_request_id int DEFAULT NULL COMMENT 'the mcp_auth_requests row whose consent made this grant (its IP and user agent are the record of where the connection was started)',
  redirect_uri varchar(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the verified return address the grant was made through — what the user was shown',
  resource varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'the resource its tokens are good for, compared exactly (utf8mb4_bin); a token presented elsewhere is refused',
  host varchar(255) NOT NULL,
  jwt_version int NOT NULL COMMENT 'JWT_VERSION when the grant was made; a mismatch at use means everyone was logged out, and the grant is dead',
  reset_risk_ack_at datetime DEFAULT NULL COMMENT 'when the user accepted, on the consent pane, the warning that their own address is one YisraCase reads (a connection that reads mail can see a password-reset email). NULL = the warning did not apply or was not shown',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at datetime DEFAULT NULL COMMENT 'last successful token use (UTC); 30 idle days end the grant',
  idle_warned_at datetime DEFAULT NULL COMMENT 'when the "ends in a week" email went out for the current idle stretch; cleared on use',
  revoked_at datetime DEFAULT NULL COMMENT 'terminal: a revoked grant is never revived — the user connects again',
  revoked_reason varchar(64) DEFAULT NULL COMMENT 'user | admin | client (its own /oauth/revoke) | password_change | user_disabled | idle | code_replay | refresh_reuse | jwt_version',
  revoked_by tinyint DEFAULT NULL COMMENT 'users.user who revoked it; NULL when the system did',
  PRIMARY KEY (id),
  KEY idx_mcp_grants_user (user_id, revoked_at),
  KEY idx_mcp_grants_client (mcp_client_id),
  CONSTRAINT fk_mcp_grants_client FOREIGN KEY (mcp_client_id) REFERENCES mcp_clients (id)
) ENGINE=InnoDB COMMENT='MCP OAuth: one row per connection a staff member approved (§8). Sensitive tier (lib/sqlGuard)';

CREATE TABLE IF NOT EXISTS mcp_grant_levels (
  id int NOT NULL AUTO_INCREMENT,
  grant_id int NOT NULL,
  level varchar(16) NOT NULL COMMENT 'read | write | send | dev (ref/MCP_OAUTH_DESIGN.md §5). App-validated',
  granted_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when it was last ticked; a re-tick after expiry updates this row (history is in admin_audit_log, tool mcpOauth)',
  expires_at datetime DEFAULT NULL COMMENT 'NULL = lasts as long as the grant (read / write / send); dev lapses 30 days after its password step-up',
  granted_by tinyint NOT NULL COMMENT 'users.user who ticked it — the grant''s own user',
  expiry_warned_at datetime DEFAULT NULL COMMENT 'when the "lapses in a week" email went out for this expires_at; cleared on a re-tick',
  removed_at datetime DEFAULT NULL COMMENT 'set when the user narrows the grant; a removed level is off until re-ticked',
  PRIMARY KEY (id),
  UNIQUE KEY uk_mcp_grant_levels (grant_id, level),
  CONSTRAINT fk_mcp_grant_levels_grant FOREIGN KEY (grant_id) REFERENCES mcp_grants (id)
) ENGINE=InnoDB COMMENT='MCP OAuth: the levels a grant holds, one row per grant and level (§5, §8). Sensitive tier (lib/sqlGuard)';

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  token_hash char(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'SHA-256 (hex) of the token. The token itself is never stored',
  kind varchar(8) NOT NULL COMMENT 'code (60 s, single use) | access (60 min) | refresh (30 idle days, rotated on every use)',
  grant_id int NOT NULL,
  auth_request_id int DEFAULT NULL COMMENT 'kind=code only: the mcp_auth_requests row whose PKCE challenge the token request must answer',
  rotated_from bigint unsigned DEFAULT NULL COMMENT 'kind=refresh only: the id of the refresh token this one replaced (NULL for the first of a grant, and on code and access rows). UNIQUE: a refresh token has one successor. A spent refresh presented again is reuse once its 60 s window has passed OR its successor refresh has been used; using the successor ACCESS token does not close the window',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at datetime NOT NULL,
  spent_at datetime DEFAULT NULL COMMENT 'a code or a refresh token is spent once. A spent token presented again is REUSE and revokes the grant — except a refresh repeat inside successor_until',
  successor_enc text COMMENT 'kind=refresh, spent: the pair issued in its place, ENCv1 ciphertext (lib/credentialCrypto), kept at most 60 s so a lost response can be answered again; cleared after. The ONLY token material stored anywhere, and never in clear',
  successor_until datetime DEFAULT NULL COMMENT 'the end of that 60 s window (UTC)',
  PRIMARY KEY (id),
  UNIQUE KEY uk_mcp_tokens_hash (token_hash),
  KEY idx_mcp_tokens_grant (grant_id, kind),
  KEY idx_mcp_tokens_expires (expires_at),
  UNIQUE KEY uk_mcp_tokens_rotated_from (rotated_from),
  CONSTRAINT fk_mcp_tokens_grant FOREIGN KEY (grant_id) REFERENCES mcp_grants (id)
) ENGINE=InnoDB COMMENT='MCP OAuth: authorization codes, access and refresh tokens, by hash (§7.3). Spent code and refresh rows are KEPT until their grant is dead — deleting one turns a replayed stolen token into an unknown token and loses the theft signal. Denied to every session key (lib/sqlGuard SECRET_TABLES)';

CREATE TABLE IF NOT EXISTS mcp_call_log (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  grant_id int NOT NULL COMMENT 'mcp_grants.id (no foreign key: a log). A request refused before a grant is known — a bad or dead token — is not a row here; it goes to admin_audit_log (tool mcpOauth)',
  user_id tinyint NOT NULL COMMENT 'users.user the call acted as',
  mcp_client_id int NOT NULL,
  tool varchar(64) NOT NULL COMMENT 'the MCP tool called',
  method varchar(8) DEFAULT NULL COMMENT 'for a tool that calls a route: its HTTP method',
  route varchar(255) DEFAULT NULL COMMENT 'for a tool that calls a route: the path',
  tier tinyint DEFAULT NULL COMMENT 'lib/caseySensitivity tier of that route (0-3), when one applies',
  args text COMMENT 'the call''s arguments as JSON text, cut at 4 KB (so not always valid JSON — hence text). Never a header or a token',
  args_truncated tinyint(1) NOT NULL DEFAULT '0',
  outcome varchar(16) NOT NULL DEFAULT 'started' COMMENT 'started | ok | error | refused. The row is INSERTED before the call runs (a failed insert means the call does not run) and updated after; a row left at started is a call that never reported back',
  http_status smallint DEFAULT NULL,
  error varchar(500) DEFAULT NULL,
  duration_ms int DEFAULT NULL,
  request_ip varchar(64) DEFAULT NULL,
  user_agent varchar(255) DEFAULT NULL,
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at datetime DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_mcp_call_log_grant (grant_id, created_at),
  KEY idx_mcp_call_log_user (user_id, created_at),
  KEY idx_mcp_call_log_created (created_at)
) ENGINE=InnoDB COMMENT='MCP OAuth: one row per tool call made through a grant, refused calls included (§8). Sensitive tier (lib/sqlGuard)';
