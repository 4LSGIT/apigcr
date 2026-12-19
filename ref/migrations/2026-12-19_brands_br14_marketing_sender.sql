-- Brands BR14 — brands.marketing_sender and brands.marketing_reply_to: a brand's own
-- marketing transport (a bulk_ok email_credentials address) and Reply-To.
-- Applied by scripts/brandsBr14MarketingSender.js --apply (CHECK by default; one
-- statement per column under a short lock wait). The script is the record of the
-- checks around it and of the column comments (its COLUMNS).
-- BEFORE the backend: brandService names both columns.

ALTER TABLE `brands` ADD COLUMN `marketing_sender` varchar(255) DEFAULT NULL, ALGORITHM=INSTANT;
ALTER TABLE `brands` ADD COLUMN `marketing_reply_to` varchar(255) DEFAULT NULL, ALGORITHM=INSTANT;
