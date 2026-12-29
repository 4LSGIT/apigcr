// lib/tenantDefaults.js
//
/**
 * 4LSG's own literals answer the implicit tenant ONLY (tenancy T8d-1).
 *
 * About forty sites carry a literal that is the FIRST firm's own — its app
 * URL, its automations / IT / docs addresses, its name, its domain, the id of
 * its Google credential — as the last resort when a setting is missing. For
 * the implicit tenant (4LSG) that literal still answers, byte for byte. For
 * any other tenant a missing setting is MISSING: the site fails closed — no
 * link built, no mail or text sent, an own-domain matcher that matches
 * nothing — and never borrows the first firm's value. It is the same rule as
 * the env fallback in lib/firmConfig.js valueFor().
 *
 *   implicitOnly(literal, what)    → the literal, or null for another tenant
 *   isImplicit(what)               → true for the implicit tenant, and no log:
 *                                    for a rule another tenant does not have
 *   implicitOrThrow(literal, what) → the literal, or throws
 *                                    TENANT_SETTING_MISSING ({setting, tenantId})
 *   implicitElse(literal, what, own) → the literal; for another tenant own(),
 *                                    else null — for a site whose literal was
 *                                    the WHOLE default (no setting read there)
 *   ownAppUrl(raw)                 → a tenant's app_url as a link base: the
 *                                    implicit tenant's as written; another's
 *                                    https origin, null when blank, else throws
 *                                    TENANT_SETTING_INVALID ({setting, tenantId})
 *
 * WHOSE. The tenant the code is working for, decided the way the cfg() read
 * beside the literal decides it: tenant.currentOrOnly() — the ambient tenant;
 * with no ambient, the registry's only tenant while there is exactly one;
 * else it throws NO_TENANT (lib/tenant.js). One rule, so a literal default
 * and the setting read next to it can never answer for two different tenants.
 *
 * "MISSING" INCLUDES "NOT LOADED YET". cfg() is synchronous and answers from
 * a per-tenant cache; on a cold instance, before a tenant's settings have
 * loaded, cfg() is blank for a key the tenant HAS set. The implicit tenant
 * rides through on the env fallback and these literals; another tenant has
 * neither, so its site fails closed (a refused send, a thrown link) although
 * the value exists. The process entry must therefore prime lib/firmConfig for
 * a tenant (firmConfig.prime / ensureLoaded) before serving it — a helper
 * here cannot wait, and must not guess.
 *
 * `what` names the setting key (or, where no setting exists yet, the value:
 * 'ai credential'). It is all that is ever logged or thrown, with the tenant
 * id — NEVER the literal.
 *
 * A leaf beside lib/tenant.js on purpose, not a function of lib/firmConfig.js:
 * dozens of suites mock firmConfig with a partial factory, and a helper living
 * there would be undefined in every one of them.
 *
 * tests/tenantDefaults.sweep.test.js fails on a 4LSG literal in lib/ routes/
 * services/ startup/ server.js that is neither behind one of these three
 * functions nor a classified row of its allow-list.
 */
'use strict';

const tenant = require('./tenant');

const warned = new Set();   // `${tenant id}:${what}` already logged — one line per tenant and value, not one per call

// `entry` is the exported function the read came in through, so the no-ambient
// tally (lib/tenant.js) lists the SITE that holds the literal, not this file.
function whose(what, entry) {
  return tenant.currentOrOnly('default:' + what, entry);
}

/**
 * `literal` when the code is working for the implicit tenant; null for any
 * other tenant, logged once per tenant and `what`.
 */
function implicitOnly(literal, what) {
  const t = whose(what, implicitOnly);
  if (t === tenant.implicit()) return literal;
  const k = `${t.id}:${what}`;
  if (!warned.has(k)) {
    warned.add(k);
    console.warn(`[tenantDefaults] "${what}" is not set or not loaded for tenant ${t.id} and has no default — failing closed`);
  }
  return null;
}

/**
 * Is the code working for the implicit tenant? For a RULE that is that
 * tenant's alone (a line its bar rules require) and that another tenant simply
 * does not have: nothing fails closed there, so nothing is logged.
 */
function isImplicit(what) {
  return whose(what, isImplicit) === tenant.implicit();
}

/** implicitOnly() for a site whose "cannot do this" is a throw. */
function implicitOrThrow(literal, what) {
  const t = whose(what, implicitOrThrow);
  if (t === tenant.implicit()) return literal;
  const err = new Error(`"${what}" is not set for tenant ${t.id}`);
  err.code = 'TENANT_SETTING_MISSING';
  err.setting = what;
  err.tenantId = t.id;
  throw err;
}

/**
 * For a site where 4LSG's literal was the whole default — no setting was ever
 * read there, and for the implicit tenant none is read now: `literal`. For any
 * other tenant, what `own()` answers (its own setting); when that is empty,
 * null, logged once as implicitOnly() logs it. `own` is never called for the
 * implicit tenant.
 */
function implicitElse(literal, what, own) {
  const t = whose(what, implicitElse);
  if (t === tenant.implicit()) return literal;
  const v = typeof own === 'function' ? own() : null;
  if (v != null && v !== '') return v;
  return implicitOnly(literal, what);
}

/**
 * A tenant's own `app_url` setting as the base of a link (`raw` is what
 * cfg('app_url') answered). The implicit tenant: `raw` exactly as it is,
 * trailing slash and all — what its links were always built on. Any other
 * tenant: blank → null (the site's implicitOrThrow then says MISSING);
 * otherwise it must parse as an https address with no username or password,
 * and its ORIGIN is the base (path, query and trailing slash dropped);
 * anything else throws TENANT_SETTING_INVALID ({setting, tenantId}) — never
 * the raw text, which a link carrying a secret would otherwise be built on.
 */
function ownAppUrl(raw) {
  const t = whose('app_url', ownAppUrl);
  if (t === tenant.implicit()) return raw;
  if (raw == null || String(raw).trim() === '') return null;
  let u = null;
  try { u = new URL(String(raw).trim()); } catch (_) { /* not an address */ }
  if (u && u.protocol === 'https:' && !u.username && !u.password && u.hostname) return u.origin;
  const err = new Error(`"app_url" is not a plain https address for tenant ${t.id}`);
  err.code = 'TENANT_SETTING_INVALID';
  err.setting = 'app_url';
  err.tenantId = t.id;
  throw err;
}

module.exports = { implicitOnly, implicitOrThrow, implicitElse, isImplicit, ownAppUrl };
