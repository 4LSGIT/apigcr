// lib/tenant.js
//
/**
 * The tenant spine (tenancy P0, slice T1): what a tenant IS inside this
 * process, the registry that hands tenants out, and the ambient that says
 * which tenant the running code is working for. ref/plans.md "YC 3.0 —
 * Tenancy plan" holds the ten invariants; this module is where 4 and 5 start.
 *
 * A TENANT is a frozen object the registry made: { id, slug }.
 *   id    immutable positive integer. The implicit tenant is 1.
 *   slug  a short lower-case label for logs, keys and names. Never a
 *         database name, never a hostname.
 * Identity is the object itself. isTenant(x) is true ONLY for an object this
 * registry created (a WeakSet) — never for a look-alike built from a request:
 * `{ id: 1, slug: '…' }` typed by a caller is not a tenant, and nothing that
 * opens a connection (lib/tenantDb.js) accepts it.
 *
 * THE REGISTRY runs in IMPLICIT mode until `yc_master` exists (T8): ONE
 * tenant, built from the environment at load — id 1, slug TENANT_SLUG
 * (default '4lsg'; a value that is not a slug throws at load, so a bad deploy
 * fails its boot instead of serving). resolveHost(host) answers that tenant
 * for every host. T8 replaces the BODY of resolveHost with a lookup in the
 * registry loaded from `yc_master`, where an unknown, disabled or mismatched
 * host throws (invariant 5: no fallback, no default tenant) — callers do not
 * change. It stays synchronous: it is called once per request, before
 * anything may await.
 *
 * THE AMBIENT is an AsyncLocalStorage (the pattern of lib/domainEvents.js's
 * loop guard). run(tenant, fn) enters it; current() reads it (null outside);
 * must() reads it or throws NO_TENANT. Everything fn starts — awaits, timers,
 * promises still running after fn returned — sees the tenant. What does NOT
 * inherit it: a callback that fires from an event source created OUTSIDE the
 * run. The one that matters is the request stream: a body reader that calls
 * next() from the stream's own 'end' / 'close' event MAY continue in the
 * CONNECTION's context, not the middleware's, with the ambient entered before
 * it gone. Measured (tests/tenantChain.test.js, "who keeps it"):
 * lib/multipartBody.js, lib/rawBodyFallback.js and a route that pipes the
 * request into busboy itself lose it when they attach as the request arrives
 * (headers and body in one socket write or in two, alike) and keep it when
 * they attach only after the whole body is already there — so the outcome
 * depends on what ran before the reader; express.json, express.urlencoded
 * and multer keep it regardless. That is why server.js enters the ambient
 * twice, unconditionally — after the front door and again after its parsers
 * — and why a route that reads the request stream itself re-enters with
 * run(req.tenant, …) in its callback before it reads the ambient.
 * req.tenant is a property of the request and survives everything.
 *
 * THE OTHER HAZARD: the ambient can be WRONG, not just null. A long-lived
 * resource created lazily INSIDE one request — a timer, a pooled socket, a
 * forked child, a limiter's queue — captures that request's tenant, and the
 * callbacks it fires later run in it: must() there returns another request's
 * tenant and does not throw. Continuations of a promise or an await are safe
 * (they belong to whoever awaits). A single-flight cache loader runs in its
 * FIRST caller's context, so a cache is keyed and loaded by an EXPLICIT
 * tenant argument, never by current() inside the loader. (A timer and a
 * single-flight loader are pinned in tests/tenant.test.js.)
 *
 * A run inside a run is allowed and the inner tenant wins until it returns
 * (the cron tick loops over tenants inside one request — T7).
 *
 * ONE place reads the ambient: services/reportService.js reportTenant(), as
 * the second source after the db handle it was given. The exact list is in
 * tests/tenantSpine.sweep.test.js; later slices open that guard one consumer
 * at a time.
 */
'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const IMPLICIT_ID = 1;
const DEFAULT_SLUG = '4lsg';

const made = new WeakSet();          // every tenant object this registry created
const byIdMap = new Map();           // id → tenant
const als = new AsyncLocalStorage();

/** Build and register one tenant. The only way a tenant comes to exist. */
function make({ id, slug }) {
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('tenant id must be a positive integer');
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw new TypeError('tenant slug must match ' + SLUG_RE);
  if (byIdMap.has(id)) throw new Error(`tenant id ${id} is already registered`);
  for (const t of byIdMap.values()) {
    if (t.slug === slug) throw new Error(`tenant slug ${slug} is already registered`);
  }
  const t = Object.freeze({ id, slug });
  made.add(t);
  byIdMap.set(id, t);
  return t;
}

function slugFromEnv() {
  const raw = process.env.TENANT_SLUG;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_SLUG;
  return String(raw).trim();          // not a slug → make() throws at load
}

const IMPLICIT = make({ id: IMPLICIT_ID, slug: slugFromEnv() });

/** True only for an object this registry created. */
function isTenant(x) {
  return typeof x === 'object' && x !== null && made.has(x);
}

/** The one tenant of implicit mode. */
function implicit() {
  return IMPLICIT;
}

/** Every registered tenant, by id. A fresh frozen array. */
function all() {
  return Object.freeze([...byIdMap.values()].sort((a, b) => a.id - b.id));
}

/** The tenant with this id (an integer, exactly), else null. */
function byId(id) {
  return Number.isSafeInteger(id) && byIdMap.has(id) ? byIdMap.get(id) : null;
}

/**
 * The tenant a request for `host` belongs to. `host` is what
 * lib/frontDoor.hostOf(req) returned — never a header read here.
 * IMPLICIT MODE: the implicit tenant, whatever the host. (T8: the registry's
 * answer for the host, or a throw.)
 */
function resolveHost(host) {
  return IMPLICIT;
}

/** Run fn(...args) with `tenant` as the ambient tenant; returns what fn returns. */
function run(tenant, fn, ...args) {
  if (!isTenant(tenant)) throw new TypeError('tenant.run: not a tenant from the registry');
  if (typeof fn !== 'function') throw new TypeError('tenant.run: fn must be a function');
  return als.run(tenant, fn, ...args);
}

/** The ambient tenant, or null when the running code is in none. */
function current() {
  return als.getStore() || null;
}

/** The ambient tenant; throws (code NO_TENANT) when there is none. */
function must() {
  const t = als.getStore();
  if (!t) {
    const err = new Error('No tenant in context: this code ran outside tenant.run() — enter it from the request\'s tenant or the job\'s trusted tenant identity');
    err.code = 'NO_TENANT';
    throw err;
  }
  return t;
}

const api = { isTenant, implicit, all, byId, resolveHost, run, current, must };

// Test seam — registers further tenants so a suite can prove two tenants never
// see each other. It is NOT a production path: the export does not exist
// unless jest is running the process (tests/tenant.test.js pins its absence).
if (process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined) {
  api._test = function _test({ add } = {}) {
    return add ? make(add) : null;
  };
}

// Frozen: nothing can swap isTenant or resolveHost for a more agreeable one.
module.exports = Object.freeze(api);
