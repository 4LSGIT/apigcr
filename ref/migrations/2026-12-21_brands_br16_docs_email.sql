-- Brands BR16 — where clients are told to email documents.
--   brands.docs_email: a brand's own documents address (NULL = the brand's email).
--   app_settings firm_docs_email: the firm's, seeded with the address the sending
--   form's message printed until now, so the firm's message is unchanged.
-- Applied by scripts/brandsBr16DocsEmail.js --apply (CHECK by default; each step
-- only when missing, the ALTER under a short lock wait; an existing settings row
-- is left as it is). The script is the record of the checks around them.
-- Not in the report manifest: no yc_report regrant.

ALTER TABLE `brands`
  ADD COLUMN `docs_email` varchar(255) DEFAULT NULL COMMENT 'where this brand''s clients are told to email documents, in the sending form''s document-request message (lib/docsEmail.js). NULL = the brand''s email; both NULL = the message names no address, only the upload link - never the firm''s',
  ALGORITHM=INSTANT;

INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('firm_docs_email', 'DOCS@4LSG.COM', 0, 1);
