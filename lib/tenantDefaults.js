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
 *   implicitOrThrow(literal, what) → the literal, or throws
 *                                    TENANT_SETTING_MISSING ({setting, tenantId})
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
 * services/ startup/ server.js that is neither behind one of these two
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

module.exports = { implicitOnly, implicitOrThrow };
