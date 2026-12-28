-- Leads L3a — the two tables behind the visit count of a public booking page
-- (services/pageVisitService.js, POST /api/book/:slug/visit).
--
-- DEPLOY ORDER — THE HOUSE ORDER: THIS FIRST, THEN THE CODE.
--   1. node scripts/leadsL3aMigrate.js           (CHECK)
--   2. node scripts/leadsL3aMigrate.js --apply
--   3. the same on every other tenant schema: --database <schema>
--   4. land + deploy L3a
-- Deployed first, the code fails soft: the booking page books as before, every
-- visit goes uncounted and one warning alert a day says the write failed.
--
-- Run it through the script, not the SU console: the script reads the live
-- state first, refuses a table of another shape, verifies what it created and
-- may be run again. The statements below are the script's own, byte for byte
-- (tests/leadsL3a.migrate.test.js compares the two).
--
-- No DEFAULT CHARSET clause (ref/SCHEMA_CONVENTIONS.md): both tables inherit
-- utf8mb4_general_ci. page_visits.token alone is utf8mb4_bin, a lib/token.js
-- mint whose case is meaningful (after the script has run and ref/database.sql
-- is regenerated it joins BIN_COLUMNS in tests/schemaCollationBin.test.js).
-- No foreign key. PRIVACY CONTRACT, held by the column comments: page_visits
-- has no column for an IP address, a user agent or a full URL.
CREATE TABLE page_visits (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  token char(22) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'lib/token.js generateToken, answered to the page that made the visit and held there in a variable only (no cookie, no browser storage). Leads L3c sends it back with a booking. Not a credential: it reads nothing. _bin: case-sensitive',
  kind varchar(20) NOT NULL COMMENT 'what was visited: booking = a public booking page. App-validated (lib/pageVisit.js KINDS), not DB-enforced',
  target_id int unsigned NOT NULL COMMENT 'the row visited: booking_views.id while kind is booking. No foreign key',
  host varchar(255) DEFAULT NULL COMMENT 'the host name the page was served on, as the request says it (lib/frontDoor.js hostOf), lower case. A name only: no path, no query',
  visited_at datetime NOT NULL COMMENT 'when the page reported the visit (UTC, the server''s clock)',
  src varchar(30) DEFAULT NULL COMMENT 'the page''s attribution tag (?src=, else the pinned address''s default), in the shape of lib/bookingSrc.js; NULL = none or not of that shape',
  utm_source varchar(64) DEFAULT NULL COMMENT '?utm_source= of the page''s own address, trimmed and lower-cased; letters, digits, space and _ . + - only, at most 64 (lib/pageVisit.js); NULL = none or anything else',
  utm_medium varchar(64) DEFAULT NULL COMMENT '?utm_medium=, by the rule of utm_source',
  utm_campaign varchar(64) DEFAULT NULL COMMENT '?utm_campaign=, by the rule of utm_source',
  ref_host varchar(255) DEFAULT NULL COMMENT 'the HOST NAME of the page the visitor came from (document.referrer), lower case; never its path or query. For an embedded page: the site that embeds it. NULL = none, or not a host name',
  ad varchar(20) DEFAULT NULL COMMENT 'google = the address carried a gclid, facebook = an fbclid; the click id itself is never sent or stored. NULL = neither',
  visitor_day_hash char(16) DEFAULT NULL COMMENT 'the same visitor on the same UTC day reads the same: the first 16 hex characters of HMAC-SHA256 over the client address and user agent under that day''s key (page_visit_salts). Neither input is stored; the key is deleted after its second day, and nothing links two days. NULL = the request had no client address',
  appt_id int DEFAULT NULL COMMENT 'appts.appt_id of the appointment booked on this visit. Unused until leads L3c; NULL = none. No foreign key',
  PRIMARY KEY (id),
  UNIQUE KEY uk_page_visits_token (token),
  KEY idx_page_visits_target (kind, target_id, visited_at),
  KEY idx_page_visits_visited (visited_at)
) ENGINE=InnoDB COMMENT='Leads L3a: one row per load of a public page that ran the page''s script (POST /api/book/:slug/visit, services/pageVisitService.js). PRIVACY CONTRACT: no IP address, no user agent, no full URL, no query string, no click id, no contact — only what the columns below say. A page that runs no script (a link preview, most robots) is not counted. Written once, never updated, except appt_id (leads L3c)';
CREATE TABLE page_visit_salts (
  day date NOT NULL COMMENT 'the UTC day this key serves (UTC_DATE() when it was made)',
  salt binary(32) NOT NULL COMMENT '32 random bytes (crypto.randomBytes). Never logged, never sent',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'when the day''s first visit made it (UTC)',
  PRIMARY KEY (day)
) ENGINE=InnoDB COMMENT='Leads L3a: the key of page_visits.visitor_day_hash, one random key per UTC day, made by the first visit of that day (services/pageVisitService.js). A new day''s first visit deletes every row before yesterday. A KEY: with it a known address and user agent can be tested against that day''s visits. Sensitive tier (lib/sqlGuard.js)';
