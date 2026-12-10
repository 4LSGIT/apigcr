// lib/portalBrand.js
//
// The brand a client-portal request is for — THE ONE SEAM between the portal
// and the host the request came on (Brands BR11, ref/BRANDS_DESIGN.md).
//
// Fred's ruling (2026-12-10): a brand's clients use the portal, and the portal
// is branded BY HOST — opened on a brand's host it shows that brand, and its
// login code is named and sent as the brand.
//
// A brand's portal has its OWN host: a `hosts` row of role 'portal' that
// carries the brand (hosts-routes S4d; lib/publicHosts.js). This answers that
// row's brand when the request came for such a host (lib/frontDoor.hostOf —
// x-original-host only from the front door once the mode is accept), and null
// — the firm — everywhere else: the app host, where the portal has always
// answered; a portal host without a brand (the firm's own); a public host,
// which serves no portal at all; an unknown host.
//
// RULES the body keeps:
//   * It returns a brands.id or null, and nothing else of the request reaches
//     a caller. routes/portal.branding.js is an unauthenticated route whose
//     safety is that no request value can choose what it reads.
//   * It never throws: a host list that cannot be read is the firm.
//   * It is SYNCHRONOUS: both callers use the value inline, and a Promise is
//     not a brand id — every request would silently be the firm.
//   * The day it can answer a brand, GET /api/portal/branding varies by host:
//     the route already answers a brand's portal `no-store` (a shared cache
//     must not hand one host's logo to another); keep it so.
'use strict';

/** → brands.id of the brand this portal request is for, or null = the firm. */
function brandIdOf(req) {
  try {
    const publicHosts = require('./publicHosts');   // lazy require (convention)
    const host = require('./frontDoor').hostOf(req);
    if (!publicHosts.isPortal(host)) return null;
    const id = publicHosts.brandOfHost(host);
    return id == null ? null : id;
  } catch (_) {
    return null;
  }
}

/**
 * WHICH CASES A PORTAL SHOWS (Brands BR12 — Fred, 2026-12-10): each portal
 * shows its own. A brand's portal shows the client's cases of that brand; the
 * firm's portal shows the cases with no brand. A client with cases under both
 * signs in to each. It is a display rule, not an access boundary — the same
 * person, the same login — so signing in is never refused by brand; but it
 * holds at EVERY read of a case (the list, a case by id, its documents and
 * uploads), or a case missing from the list would still open by its address.
 *
 * → { sql, params }: a clause for a query whose `cases` alias is `c`, to be
 * appended inside its WHERE. Anything but null or a positive integer throws:
 * a caller that hands over a Promise or a request value must fail, not show
 * the firm's cases.
 */
function caseScope(brandId) {
  return scope('c.brand_id', brandId, 'caseScope');
}

/**
 * WHICH CARDS A PORTAL SHOWS (Brands BR13 — Fred, 2026-12-10): each portal
 * shows its own, exactly as it shows its own cases. A card belongs to ONE
 * portal: portal_cards.brand_id NULL is the firm's portal, an id that brand's.
 * A brand's portal starts with no cards and shows only those made for it —
 * the firm's Payments card, whose link is the firm's payment page, never
 * appears under a brand's name.
 *
 * → { sql, params } for a query on portal_cards with NO alias, appended
 * inside its WHERE. Throws like caseScope; lib/portalCardEngine.renderCards
 * turns that into no cards at all, never the firm's.
 */
function cardScope(brandId) {
  return scope('brand_id', brandId, 'cardScope');
}

function scope(column, brandId, who) {
  if (brandId == null) return { sql: ` AND ${column} IS NULL`, params: [] };
  if (!Number.isInteger(brandId) || brandId <= 0) {   // isInteger is false for anything that is not a number
    throw new Error(`portalBrand.${who}: a brand id is null or a positive integer`);
  }
  return { sql: ` AND ${column} = ?`, params: [brandId] };
}

module.exports = { brandIdOf, caseScope, cardScope };
