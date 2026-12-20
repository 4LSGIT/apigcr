-- Brands BR14b — comm_unsub_tokens.brand_id (the brand a marketing send's unsubscribe
-- token belongs to, stamped at mint) and brands.unsub_own_host (build that brand's
-- unsubscribe links on its own public host).
-- Applied by scripts/brandsBr14bUnsubBrand.js --apply (CHECK by default; one
-- statement per column under a short lock wait). The script is the record of the
-- checks around it and of the column comments (its COLUMNS).
-- BEFORE the backend: unsubService and brandService name the columns.

ALTER TABLE `comm_unsub_tokens` ADD COLUMN `brand_id` int unsigned DEFAULT NULL, ALGORITHM=INSTANT;
ALTER TABLE `brands` ADD COLUMN `unsub_own_host` tinyint(1) NOT NULL DEFAULT '0', ALGORITHM=INSTANT;
