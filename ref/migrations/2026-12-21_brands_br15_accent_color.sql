-- Brands BR15 — brands.accent_color: a brand's own accent colour on its public pages (NULL = none).
-- Applied by scripts/brandsBr15AccentColor.js --apply (CHECK by default; one
-- statement under a short lock wait). The script is the record of the checks
-- around it; the statement below is its ADD_ACCENT_COLOR.
-- Not in the report manifest: no yc_report regrant.

ALTER TABLE `brands`
  ADD COLUMN `accent_color` varchar(7) DEFAULT NULL COMMENT 'the brand''s accent colour on its public pages - the document-request page''s headings, buttons and progress bars, a booking page whose view sets none, a short link''s dead-link page: #rrggbb, lower case, nothing else (brandService cleanField). NULL = no colour of its own: each page keeps the colour it had (lib/pageBrand.identity)',
  ALGORITHM=INSTANT;
