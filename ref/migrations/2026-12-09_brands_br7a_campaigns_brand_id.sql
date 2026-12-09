-- Brands BR7a — campaigns.brand_id: the brand a campaign is sent as (NULL = the firm).
-- Applied by scripts/brandsBr7CampaignsBrandId.js --apply (CHECK by default; one
-- statement under a short lock wait). The script is the record of the checks
-- around it; the statement below is its ADD_BRAND_ID.
-- `campaigns` is a report-manifest table: the yc_report regrant
-- (scripts/reportGrantUserProvision.js --apply --rotate, root) follows it, before the backend.

ALTER TABLE `campaigns`
  ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this campaign speaks for; NULL = the firm. Chosen at compose, OPERATIONAL campaigns only (campaignService.createCampaign refuses it on a marketing one: that send is the law firm''s own). Read at send as the brand behind {{firm.*}}, {{brand.*}} and {{staff.*}}. No FK: brands are deactivated, never deleted' AFTER `design_id`,
  ALGORITHM=INSTANT;
