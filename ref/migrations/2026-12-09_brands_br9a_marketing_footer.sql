-- Brands BR9a — brands.marketing_footer: a brand's own marketing footer lines (NULL = the firm's).
-- Applied 2026-12-09 by scripts/brandsBr9MarketingFooter.js --apply (CHECK by default; one
-- statement under a short lock wait). The script is the record of the checks
-- around it; the statement below is its ADD_MARKETING_FOOTER.
-- Not in the report manifest: no yc_report regrant.

ALTER TABLE `brands`
  ADD COLUMN `marketing_footer` json DEFAULT NULL COMMENT 'what a MARKETING email sent as this brand says in its compliance footer: {attorney_name, debt_relief_statement, ad_label}, each {"mode":"none"} (the line is left out) or {"mode":"own","text":"..."}; a key that is absent = the firm''s value. NULL = the firm''s for all three (lib/complianceFooter.js, brandService.marketingFooterValues)',
  ALGORITHM=INSTANT;
