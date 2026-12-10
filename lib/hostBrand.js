// lib/hostBrand.js
//
/**
 * Whose host a request came for — the one answer for every route that brands
 * a token-less response by its host (the manage dead-link config; the
 * portal's branding by host).
 *
 * hostBrand(req) → `{ brand_id }` when the request's host
 * (lib/frontDoor.hostOf — x-original-host only from the front door once the
 * mode is accept) is an active PUBLIC or PORTAL row of `hosts` that carries a
 * brand, else null: the firm's own host, the app host, an unknown host, or a
 * host list that cannot be read. NEVER throws. Keyed on the host row only —
 * a retired brand's host still names its brand (the caller decides what a
 * brand that cannot be read means).
 */
'use strict';

function hostBrand(req) {
  try {
    const brandId = require('./publicHosts').brandOfHost(require('./frontDoor').hostOf(req));   // lazy require (convention)
    return brandId == null ? null : { brand_id: brandId };
  } catch (_) {
    return null;
  }
}

module.exports = { hostBrand };
