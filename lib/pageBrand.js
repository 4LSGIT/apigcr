// lib/pageBrand.js
//
/**
 * Whose page a public page is — the one rule for a page that has no brand of
 * its own to read (a video, a short link's dead end, a form): the firm's, or
 * one of its brands.
 *
 * pageBrand(req, db, { stamped, caseId }) → the brand row (brandService
 * getCached) or null = the firm. In order:
 *   1. `stamped` — a brand_id the record behind the link was GIVEN for this
 *      very purpose (an unsubscribe token's brand, an appointment's). A number
 *      names the brand; null says the record is the firm's and ends the search
 *      (a firm record opened on a brand's address is still the firm's);
 *      undefined = the page has no such record.
 *   2. the brand whose host served the request (lib/hostBrand: an active
 *      public or portal row of `hosts` carrying a brand). A link on a brand's
 *      own address is that brand's page, whoever opens it.
 *   3. `caseId` — a case the link is ABOUT (a video's ?ca=, a form's
 *      ?case_id=): that case's cases.brand_id. Association, not a stamp, so
 *      it comes after the host.
 *   4. the firm.
 * An unbranded page behaves exactly as it did before brands. NEVER throws: a
 * brand that cannot be read is the firm's page, not an error on a public URL.
 *
 * identity(brand) → what a page prints for a brand, each value trimmed and
 * '' when the brand has none (a page then prints NOTHING there — never the
 * firm's value under a brand's name): { name, logo_url, site_url, favicon_url,
 * phone, email, public_url, accent_color }. The URLs are '' unless http(s);
 * the colour is '' unless it is exactly #rrggbb (pages write it into CSS).
 */
'use strict';

const { hostBrand } = require('./hostBrand');

async function pageBrand(req, db, { stamped, caseId } = {}) {
  try {
    const brandService = require('../services/brandService');   // lazy require (convention)
    if (stamped !== undefined) return stamped == null ? null : ((await brandService.getCached(db, stamped)) || null);
    const host = hostBrand(req);
    if (host) return (await brandService.getCached(db, host.brand_id)) || null;
    if (caseId == null || caseId === '') return null;
    const [[row]] = await db.query('SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1', [caseId]);
    if (!row || row.brand_id == null) return null;
    return (await brandService.getCached(db, row.brand_id)) || null;
  } catch (_) {
    return null;
  }
}

const str = (v) => (v == null ? '' : String(v).trim());
const url = (v) => (/^https?:\/\//i.test(str(v)) ? str(v) : '');

function identity(brand) {
  const b = brand || {};
  return {
    name: str(b.name),
    logo_url: url(b.logo_url),
    site_url: url(b.site_url),
    favicon_url: url(b.favicon_url),
    phone: str(b.phone),
    email: str(b.email),
    public_url: url(b.public_url).replace(/\/+$/, ''),
    accent_color: /^#[0-9a-f]{6}$/i.test(str(b.accent_color)) ? str(b.accent_color).toLowerCase() : '',
  };
}

module.exports = { pageBrand, identity };
