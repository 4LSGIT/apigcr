// lib/docsEmail.js
//
/**
 * Where a client is told to email documents, and where their upload link
 * lives — for the firm, or for the brand of the case the message is about.
 *
 * docsContact(db, caseId) → { email, base, brand_id, unread }. Never throws.
 * `unread` is true when the case has a brand that could not be read and the
 * firm's values were given instead: the caller tells the sender.
 *
 *   The firm (no case, a case with no brand, a case or brand that cannot be
 *   read): email = the `firm_docs_email` setting, else `firm_email`, else the
 *   address this code always printed (the implicit tenant only — any other
 *   tenant with neither setting gets ''); base = app_url, read as the route
 *   always read it (the same: '' for another tenant with none). `firm_docs_email` has no env fallback and `firm_email`
 *   has one, so a settings cache that has not loaded yet (a cold instance)
 *   would answer the firm email where the setting holds another address:
 *   when the setting reads blank the settings are loaded first, then read.
 *
 *   A brand's case: email = the brand's docs_email, else its email, else ''
 *   — never the firm's: a brand's client is not told to write to the firm.
 *   base = the brand's own primary public host (lib/publicHosts primaryFor: a
 *   `hosts` row carrying the brand: every public host serves /docReq, and a
 *   brand's answers for its own cases - routes/api.checklists.js
 *   caseOnThisHost; a NEW brand host needs its zone's routes first, hosts
 *   runbook), else app_url,
 *   where the page is the case's brand's all the same. Not brands.public_url:
 *   that may name a site this app does not serve.
 *
 * The values are printed as stored: the firm's address has always been
 * written in capitals, and its setting keeps that.
 */
'use strict';

// 4LSG's own address and URL: they answer the implicit tenant only
// (lib/tenantDefaults.js). Another tenant with nothing set gets '' for each —
// the shape a brand with no address already gives. Never throws.
function fallback(pick) {
  try { return pick(require('./tenantDefaults').implicitOnly) || ''; } catch (_) { return ''; }   // lazy require (convention)
}
const fallbackDocsEmail = () => fallback((implicitOnly) => implicitOnly('DOCS@4LSG.COM', 'firm_docs_email'));
const fallbackAppUrl = () => fallback((implicitOnly) => implicitOnly('https://app.4lsg.com', 'app_url'));

const norm = (v) => (v == null ? '' : String(v).trim());

/** 'https://<the brand's own primary public host>', or '' when it has none or the host list cannot be read. */
function brandBase(brandId) {
  try {
    const host = require('./publicHosts').primaryFor(brandId);   // lazy require (convention)
    return host ? 'https://' + host : '';
  } catch (_) {
    return '';
  }
}

async function firmContact() {
  let email = ''; let base = '';
  try {
    const firmConfig = require('./firmConfig');   // lazy require (convention)
    if (!norm(firmConfig.cfg('firm_docs_email'))) await firmConfig.prime();
    email = norm(firmConfig.cfg('firm_docs_email')) || norm(firmConfig.cfg('firm_email'));
    base = (firmConfig.cfg('app_url') || fallbackAppUrl()).replace(/\/+$/, '');   // as routes/api.sending.js always built it
  } catch (_) { /* the fallbacks below */ }
  return { email: email || fallbackDocsEmail(), base: base || fallbackAppUrl(), brand_id: null, unread: false };
}

async function docsContact(db, caseId) {
  const firm = await firmContact();
  if (!caseId || !db) return firm;
  let branded = false;
  try {
    const id = norm(caseId);
    if (!id) return firm;
    const [[row]] = await db.query('SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1', [id]);
    if (!row || row.brand_id == null) return firm;
    branded = true;
    const brand = await require('../services/brandService').getCached(db, row.brand_id);   // lazy require (convention)
    if (!brand) return { ...firm, unread: true };
    return {
      email: norm(brand.docs_email) || norm(brand.email),
      base: brandBase(brand.id) || firm.base,
      brand_id: Number(brand.id),
      unread: false,
    };
  } catch (_) {
    // An unreadable `cases` says nothing about a brand: the firm's, as before
    // brands. A brand that is known and cannot be read: the firm's, flagged.
    return branded ? { ...firm, unread: true } : firm;
  }
}

module.exports = { docsContact, firmContact };
