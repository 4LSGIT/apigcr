// lib/portalBrand.js
//
// The brand a client-portal request is for — THE ONE SEAM between the portal
// and the host the request came on (Brands BR11, ref/BRANDS_DESIGN.md).
//
// Fred's ruling (2026-12-10): a brand's clients use the portal, and the portal
// is branded BY HOST — opened on a brand's host it shows that brand, and its
// login code is named and sent as the brand.
//
// TODAY this answers null — the firm — for every request: the portal is served
// on the app host only, and no host row names a brand's portal. Which host
// serves a brand's portal is the hosts arc's decision; when it lands, this
// function's body becomes that arc's one lookup (the brand id of the request's
// host, from the cached host list). Its callers do not change.
//
// RULES for whatever replaces the body:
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
function brandIdOf(req) {   // eslint-disable-line no-unused-vars
  return null;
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
  if (brandId == null) return { sql: ' AND c.brand_id IS NULL', params: [] };
  if (!Number.isInteger(brandId) || brandId <= 0) {   // isInteger is false for anything that is not a number
    throw new Error('portalBrand.caseScope: a brand id is null or a positive integer');
  }
  return { sql: ' AND c.brand_id = ?', params: [brandId] };
}

module.exports = { brandIdOf, caseScope };
