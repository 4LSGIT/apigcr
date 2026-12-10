-- Brands BR13 — portal_cards.brand_id: the portal a card is on (NULL = the firm's portal).
-- Applied by scripts/brandsBr13PortalCardsBrandId.js --apply (CHECK by default; one
-- statement under a short lock wait). The script is the record of the checks
-- around it; the statement below is its ADD_BRAND_ID.
-- BEFORE the backend: the card engine reads the column and fails closed without it.

ALTER TABLE `portal_cards`
  ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id of the brand whose client portal shows this card; NULL = the firm''s portal. A card is on ONE portal and each portal renders only its own (lib/portalBrand.cardScope, read by lib/portalCardEngine.renderCards). Set in Portal Manager. card_key stays unique across all portals. No FK: brands are deactivated, never deleted' AFTER `active`,
  ALGORITHM=INSTANT;
