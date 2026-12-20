// lib/tokenTenant.js
//
/**
 * THE TENANT CLAIM — which tenant an app-minted token belongs to (tenancy T6).
 *
 * Every tenant's tokens are signed with ONE JWT_SECRET (Fred, 2026-12-19), so a
 * signature proves "this app minted it" and nothing about WHICH tenant minted
 * it. This module is what makes a token of tenant A worthless on tenant B: it
 * writes the tenant's registry id into every token the app mints and compares
 * it, at every verify, with the tenant the REQUEST resolved to.
 *
 * It is the only file that reads or writes the claim. No site spells the
 * claim's name, compares it by hand, or decides what a token without one means
 * (tests/tokenTenant.sweep.test.js).
 *
 *   stamp(payload, tenant)   -> a copy of payload carrying the claim (mints)
 *   check(payload, tenant)   -> true | false                        (verifies)
 *   macInput(tenant, text)   -> the bytes a tenant's MAC signs
 *   legacyAllowed(tenant)    -> may a pre-T6 shape still be accepted on this tenant?
 *   ofRequest(req)           -> the request's tenant, or TypeError   (mint sites)
 *   ofArgument(tenant)       -> a function's tenant argument, or TypeError
 *   forVerify(holder)        -> the holder's tenant, or null         (verify sites)
 *   ofHolder(holder)         -> the same answer, and says nothing   (a request's tenant where no token is judged: lib/doorbellTenant.js,
 *                               lib/rateLimiter.js tenantKey, lib/apiKeys.js — whose key table, whose throttle bucket)
 *   checkRequest(payload, req) -> forVerify + check
 *
 * ── THE TENANT IS ALWAYS HANDED IN ────────────────────────────────────────
 * Nothing here reads the ambient tenant (lib/tenant.js current / currentOrOnly).
 * A token is judged against the tenant the caller names — `req.tenant` at a
 * route or middleware, a `tenant` argument in a service — because the ambient
 * can be absent or, in a listener, somebody else's. stamp, check, macInput and
 * legacyAllowed throw a TypeError on anything that is not a registry tenant:
 * a mint never goes out unstamped and a verify never runs blind.
 *
 * ── A MISMATCH IS AN INVALID TOKEN ────────────────────────────────────────
 * check() answers false and the site answers exactly as it does for a bad
 * signature — same status, body, headers, audit row. The one addition is a log
 * line per refusal, `[auth] token of tenant <a> on tenant <b>` (ids only; the
 * token is never printed). A claim of the wrong TYPE — '1', null, 0, an object
 * — is a mismatch, not "no claim".
 *
 * ── TOKENS FROM BEFORE T6 (the claimless branch) ──────────────────────────
 * A token minted before this shipped carries no claim. It is accepted ONLY on
 * the implicit tenant, never on any other; the same goes for a MAC of the
 * pre-T6 shape (legacyAllowed). See the comment at legacyAllowed for why that
 * is safe and when the branch is dead.
 *
 * ── WHY THERE IS A JEST-ONLY BRANCH IN AUTH CODE ──────────────────────────
 * server.js resolves req.tenant before any router runs. Some 190 test suites
 * mount a router on a bare express app instead, so their requests have no
 * req.tenant. ONE allowance exists for them, in ofHolder() below and nowhere
 * else: a holder with NO tenant resolves to the implicit tenant while the
 * registry holds exactly one tenant. For it to be reached in production BOTH
 * `NODE_ENV === 'test'` and `JEST_WORKER_ID` would have to be set on the
 * server AND the registry would have to hold one tenant — where the implicit
 * tenant is the only answer there is. A tenant that is PRESENT but not a
 * registry tenant is refused everywhere, jest included. In the server process
 * a holder without a tenant is: at a verify site an invalid token (forVerify →
 * null, one console.error); at a mint site a TypeError (ofRequest, ofArgument)
 * — a login must not mint without one.
 */

'use strict';

const tenants = require('./tenant');

/** The claim's name in a token payload. Not exported: nobody else spells it. */
const CLAIM = 'tn';

const UNDER_JEST = process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined;

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function need(tenant, fn) {
  if (!tenants.isTenant(tenant)) {
    throw new TypeError(`tokenTenant.${fn}: a registry tenant is required`);
  }
  return tenant;
}

function isPayload(p) {
  return typeof p === 'object' && p !== null && !Array.isArray(p);
}

/**
 * The payload to sign: a copy carrying this tenant's claim.
 * Throws on a non-tenant, on a non-object payload, and on a payload that
 * already carries a claim (a token is stamped once, by its mint).
 */
function stamp(payload, tenant) {
  need(tenant, 'stamp');
  if (!isPayload(payload)) throw new TypeError('tokenTenant.stamp: the payload must be an object');
  if (own(payload, CLAIM)) throw new TypeError('tokenTenant.stamp: the payload already carries a tenant claim');
  return { ...payload, [CLAIM]: tenant.id };
}

/**
 * May the pre-T6 shape (a claimless token, an unframed MAC) be accepted on
 * this tenant? On the implicit tenant only.
 *
 * Safe without a date: every pre-T6 token was minted by the implicit tenant —
 * there was no other — and every token and MAC this app mints expires by its
 * own signed lifetime (login 24 h, View-as 30 min, elevation 15 min, portal
 * 90 d, upload ticket 3 h, booking form 2 h; tests/tokenTenant.sweep.test.js
 * refuses a mint without an expiry). So 90 days after T6 deploys no valid
 * pre-T6 token exists, and this branch is dead code. Whoever could still
 * produce one holds the secret, and could stamp any claim.
 *
 * Deleting it needs a shared test mint helper first: some 94 test files mint
 * staff tokens by hand, with no claim (ref/plans.md).
 */
function legacyAllowed(tenant) {
  need(tenant, 'legacyAllowed');
  return tenant === tenants.implicit();
}

/** What a refused claim is called in the log: an id, or a word — never the value itself. */
function named(payload) {
  if (!isPayload(payload) || !own(payload, CLAIM)) return 'none';
  const v = payload[CLAIM];
  return Number.isSafeInteger(v) && v > 0 ? String(v) : 'invalid';
}

/**
 * Does this VERIFIED payload belong to this tenant? Call it only on a payload
 * whose signature has already been checked.
 * true: the claim is this tenant's id; or there is no claim and legacyAllowed.
 * false (and one log line): anything else.
 */
function check(payload, tenant) {
  need(tenant, 'check');
  if (isPayload(payload)) {
    if (own(payload, CLAIM)) {
      if (payload[CLAIM] === tenant.id) return true;
    } else if (legacyAllowed(tenant)) {
      return true;
    }
  }
  console.error(`[auth] token of tenant ${named(payload)} on tenant ${tenant.id}`);
  return false;
}

/**
 * The text a tenant's MAC signs. The tenant's id is framed in front of the
 * caller's text: digits, then the first ';' — so no two tenants' inputs
 * coincide. `text` must be a string.
 *
 * A VERIFIER THAT ALSO ACCEPTS THE PRE-T6 SHAPE (a MAC over the bare text)
 * must hold the presented text to the alphabet its signer produces BEFORE it
 * computes a MAC: "no old input equals a framed one" is true of what the app
 * SIGNS (a bare timestamp, a base64url payload — neither contains ';'), not
 * of what a caller may PRESENT. A caller presenting "tn=2;<text>" as the text
 * would otherwise have tenant 2's MAC accepted by the old-shape branch.
 * lib/uploadTicket.js checks its payload's alphabet; routes/booking.js signs
 * String(Number(ts)), which cannot begin with the frame.
 */
function macInput(tenant, text) {
  need(tenant, 'macInput');
  if (typeof text !== 'string') throw new TypeError('tokenTenant.macInput: the text must be a string');
  return `${CLAIM}=${tenant.id};${text}`;
}

/**
 * The jest allowance, and the only place it lives — in this file and in the
 * server's code (tests/tokenTenant.sweep.test.js lists every file that asks
 * whether jest is running). A holder's tenant → the tenant to use, or null.
 * Exported for a caller that needs a request's tenant and judges no token:
 * it logs nothing, so null may be an ordinary answer there.
 */
function ofHolder(holder) {
  const t = holder == null ? undefined : holder.tenant;
  if (t !== undefined && t !== null) return tenants.isTenant(t) ? t : null;   // present: registry tenant or refused
  if (UNDER_JEST && tenants.all().length === 1) return tenants.implicit();
  return null;
}

/**
 * A service function's `tenant` ARGUMENT (a mint or a MAC signer that is
 * called with one). Same rule as a request: a registry tenant, or TypeError.
 */
function ofArgument(tenant) {
  const t = ofHolder({ tenant });
  if (!t) throw new TypeError('tokenTenant.ofArgument: a registry tenant is required');
  return t;
}

/** MINT sites: the request's tenant. Throws when there is none — never mint without one. */
function ofRequest(req) {
  const t = ofHolder(req);
  if (!t) throw new TypeError('tokenTenant.ofRequest: the request has no registry tenant');
  return t;
}

/**
 * VERIFY sites: the holder's tenant (a request, or a tool ctx built from one),
 * or null — which the site answers as an invalid token. Says so once per call.
 */
function forVerify(holder) {
  const t = ofHolder(holder);
  if (!t) {
    const where = holder && (holder.originalUrl || holder.url)
      ? `${holder.method || ''} ${String(holder.originalUrl || holder.url).split('?')[0]}`.trim()
      : (holder && holder.via ? `ctx ${holder.via}` : 'unknown');
    console.error(`[auth] no registry tenant at a token check (${where}) — refused`);
  }
  return t;
}

/** forVerify + check, for a middleware holding a verified payload and the request. */
function checkRequest(payload, req) {
  const t = forVerify(req);
  return !!t && check(payload, t);
}

const api = { stamp, check, macInput, legacyAllowed, ofRequest, ofArgument, ofHolder, forVerify, checkRequest };

module.exports = Object.freeze(api);
