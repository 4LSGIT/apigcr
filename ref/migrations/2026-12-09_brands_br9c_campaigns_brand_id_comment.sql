-- Brands BR9c — the COMMENT on campaigns.brand_id, in line with BR9 (a marketing
-- campaign takes a brand too). Comment only: same type, default and position, no
-- row touched, no grant touched (no yc_report regrant).
-- Applied by scripts/brandsBr9cCampaignsBrandIdComment.js --apply (CHECK by
-- default; one statement under a short lock wait; refuses a comment it does not
-- know). The statement below is its SET_COMMENT.

ALTER TABLE `campaigns`
  MODIFY COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this campaign speaks for; NULL = the firm. Chosen at compose, on either class. Operational: read at send as the brand behind {{firm.*}}, {{brand.*}} and {{staff.*}}. Marketing: the brand''s name, phone, postal address and footer lines (brands.marketing_footer) are frozen into send_snapshot when the send starts. No FK: brands are deactivated, never deleted',
  ALGORITHM=INSTANT;
