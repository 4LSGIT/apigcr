// lib/rateLimiter.js
//
// Shared fixed-window in-memory rate limiter — the exact pattern from
// routes/booking.js / routes/manage.js (which itself came from
// routes/pageLanding.js), extracted so portal routes don't hand-roll a
// fourth copy.
//
// STALE-COMMENT CORRECTION (2026-08-16): this block used to say booking.js
// and manage.js "keep their local copies for now". They do not — both now
// import makeLimiter + getClientIp from here and key on the last XFF element.
// Consumers have kept growing (portal, booking/manage, task/decision/CTA
// action routes, reports, mail, and more) — `grep -rl rateLimiter routes/`
// for the current list; this header stopped enumerating it (2026-10-13).
// routes/pageLanding.js keeps its own bucket map, but keys it on the same
// client IP as every limiter built here (lib/frontDoor.clientIpOf) since hosts-routes
// S4a; until then it keyed on `cf-connecting-ip || req.ip`, which let any
// client pick its own bucket.
//
// Per-instance on Cloud Run — buckets are process memory, so the effective
// limit is (max × instance count). Accepted best-effort, same posture as
// every existing copy.
//
// PER TENANT (T4): a bucket keyed by a user id, a key id or anything else that
// is a row id in a tenant's database is keyed through tenantKey(req, key) —
// ids collide across tenants, so user 6 of one tenant must not spend user 6
// of another's allowance. The tenant is the REQUEST's (lib/tokenTenant
// ofHolder), never the ambient. A client-IP bucket needs none.
//
// Exports:
//   makeLimiter(windowMs, max) → limited(ip) → boolean (true = OVER limit)
//   getClientIp(req)           → string
//   tenantKey(req, key)        → `t<tenant id>:<key>` (t0 = no registry tenant)

'use strict';

/**
 * Fixed-window in-memory rate limiter factory.
 * @param {number} windowMs  window length in ms
 * @param {number} max       allowed hits per window per IP
 * @returns {(ip: string) => boolean}  true when the call EXCEEDS the limit
 */
function makeLimiter(windowMs, max) {
  const buckets = new Map(); // ip -> { windowStart, count }
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, b] of buckets) {
      if (b.windowStart < cutoff) buckets.delete(ip);
    }
  }, 5 * 60 * 1000).unref();

  return function limited(ip) {
    const now = Date.now();
    let b = buckets.get(ip);
    if (!b || now - b.windowStart >= windowMs) {
      b = { windowStart: now, count: 0 };
      buckets.set(ip, b);
    }
    b.count += 1;
    return b.count > max;
  };
}

/**
 * Client IP resolution for RATE-LIMIT KEYING — lib/frontDoor.clientIpOf,
 * the one implementation. A request that came through the firm's front door
 * (it carried the shared secret, and front_door_mode is not 'off') is keyed
 * on `x-yc-client-ip` (the Worker's own header), else `cf-connecting-ip`;
 * every other request on the LAST X-Forwarded-For element. Why the last element, and why never a bare `cf-connecting-ip ||
 * req.ip` or jwt_api_audit_log's XFF-first:
 *
 *   - req.ip, under server.js's `trust proxy 1`, is that same last
 *     X-Forwarded-For element — in production the caller's address
 *     (measured 2026-12-08 in email_ingest_executions.remote_ip, which is
 *     req.ip: 29,173 rows of public IPv4 over 199 distinct addresses, 21
 *     IPv6, 4 `0.0.0.0`, and 9 `::1` inside four minutes on 2026-05-27).
 *     It is not what a limiter keys on because it knows nothing of the
 *     front door, and because it follows the trust-proxy setting.
 *   - `cf-connecting-ip` is a client-suppliable header on any request that
 *     reaches Cloud Run directly (app.4lsg.com was a direct domain mapping,
 *     CNAME ghs.googlehosted.com, verified 2026-08-05; the run.app URL
 *     always is). Keying on it from a request that has not proved it came
 *     through the front door hands an attacker a fresh bucket per request.
 *   - X-Forwarded-For: the Google Front End APPENDS the true peer IP as
 *     the LAST element; anything earlier is client-supplied. First-element
 *     resolution (the audit-log style) is fine for LOGGING honest traffic
 *     but is a bypass as a limiter key — an attacker sets their own XFF
 *     prefix and every request lands in a different bucket. A limiter
 *     keyed on attacker-controlled input rate-limits everyone except
 *     attackers. We take the LAST element.
 *
 * Behind a proxy the last element is that proxy's egress IP — one bucket
 * for everybody. That is why a front-door request is keyed on the address
 * the Worker reports instead, and why a proxy that does not send the secret
 * (the interim booking Worker) still collapses its visitors into one bucket.
 *
 * The four express-rate-limit / throttle sites that used to key on `req.ip`
 * (routes/api.hooks.js, api.esign.js, api.emailIngest.js, ringcentral.js)
 * call this too since hosts-routes S4b1. Under `trust proxy 1` req.ip IS the
 * last X-Forwarded-For element, so nothing changed for a request that did
 * not come through the front door (tests/frontDoorLimiterKeys.test.js holds
 * the comparison, and the one kind of input where the two differ: a tab or
 * a no-break space straight after the last comma, which String.trim strips
 * and express keeps).
 */
function getClientIp(req) {
  // lazy require (convention): this file is required by ~70 modules, and
  // frontDoor reads firmConfig / publicHosts — nothing of that loads here.
  return require('./frontDoor').clientIpOf(req);
}

/**
 * The bucket key of `key` for the tenant of `req`: `t<id>:<key>`. A request
 * with no registry tenant (none reaches a router through server.js) lands in
 * `t0:` — one shared bucket, so it is throttled more, never less.
 */
function tenantKey(req, key) {
  // lazy require (convention, as above)
  const t = require('./tokenTenant').ofHolder(req);
  return `t${t ? t.id : 0}:${key}`;
}

module.exports = { makeLimiter, getClientIp, tenantKey };