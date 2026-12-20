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
 * WHO READS THE AMBIENT: lib/tenantDb.js tenantFor(), as the source after
 * a tenant its caller names and the db handle it was given (T4: one function
 * for services/reportService.js and every cache that is handed a db); and
 * (T3) the two config caches, lib/firmConfig.js and lib/publicHosts.js,
 * through currentOrOnly() below — which is for those two and tenantFor()'s
 * last resort alone; and (T7) lib/taskQueue.js and
 * lib/hookSpool.js, through ambientOrSoleOrNull() — whose task a doorbell or
 * a spooled event is. The exact lists are in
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

// ── no ambient, one tenant ────────────────────────────────────────────────
// currentOrOnly() is for the two config caches (lib/firmConfig.js,
// lib/publicHosts.js) and for lib/tenantDb.js tenantFor() — one line, the
// last resort of a cache that was handed a db nobody can name a tenant for —
// and nothing else: the config caches' ~70 requirers read synchronously, some
// from code no request ever entered (module load, a boot step, a timer made
// at load).
//
// It is NOT a default tenant. It answers without an ambient only while the
// registry holds exactly ONE tenant — while there is nothing to choose
// between, so the answer cannot be the wrong tenant's. The day a second
// tenant is registered the same call THROWS NO_TENANT, for every caller, and
// no tenant is ever picked for a caller that named none (invariant 5).
//
// Every such answer is COUNTED by call site, so the list of code that will
// throw on that day exists before it: one log line per NEW site
// (`[tenant] no ambient: <file>:<fn>`), a bounded in-memory tally
// (noAmbientSites()). Finding the site costs a stack capture, so a site is
// looked for on the first calls of each (reader, argument) hint the caller
// passes — cheap to recognise, a Map lookup — and after that on one call in
// SAMPLE_EVERY, which still finds a second site behind a busy hint.
//
// The tally is OFF unless the process turns it on: server.js calls
// countNoAmbient(true) at load, and nothing else does (sweep-pinned). A script
// that loads the config caches is one tenant's by construction and reads
// config bare all day — counting there would only print noise on its stdout.
// Under jest the call is ignored (suites load server.js); a test turns the
// tally on through the test seam.
// (jest's source maps also rename stack frames, so a site's NAME is proven in
// a plain node child: tests/fixtures/noAmbientSites.fixture.js.)
const NO_AMBIENT_MAX_SITES = 200;
const NO_AMBIENT_MAX_HINTS = 500;
const CAPTURE_FIRST = 8;             // stacks captured for the first calls of a hint
const SAMPLE_EVERY = 256;            // then one call in this many
const STACK_DEPTH = 14;
const ROOT = require('path').resolve(__dirname, '..') + require('path').sep;
// Frames that are the mechanism, not the caller.
// taskQueue and hookSpool are here since T7: they ask ambientOrSoleOrNull on
// behalf of whoever enqueues, and that caller is the site to list.
// tenantDb is here since T4: tenantFor() asks on behalf of a cache that was
// handed a db. The site to list is the code that CALLED the cache: the cache
// says where it ends, with its public function (`caller` — frames above it
// are dropped) or its file (`from` — every frame of that file is skipped). A
// cache that says neither is listed itself.
const OWN_FRAMES = /[\\/]lib[\\/](tenant|tenantDb|firmConfig|publicHosts|taskQueue|hookSpool)\.js$/;
const noAmbient = { sites: new Map(), hints: new Map(), overflow: 0, calls: 0 };
let counting = false;

/**
 * `<file relative to the repo>:<function>` of the first frame that is not ours.
 * `entry` is the exported function the read came in through: the capture
 * starts above it, and a function that is NOT on the stack captures nothing
 * (every site then reads `(unknown)`).
 */
function callSite(entry, skipFile) {
  const holder = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_DEPTH;
  try { Error.captureStackTrace(holder, entry); } finally { Error.stackTraceLimit = limit; }
  for (const line of String(holder.stack || '').split('\n').slice(1)) {
    const m = /^\s*at (?:(.*?) \()?(.*?):\d+:\d+\)?$/.exec(line);
    if (!m) continue;
    const file = m[2];
    if (!file || file.startsWith('node:') || OWN_FRAMES.test(file) || file === skipFile) continue;
    const rel = file.startsWith(ROOT) ? file.slice(ROOT.length) : file;
    return `${rel.replace(/\\/g, '/')}:${m[1] || '<anonymous>'}`;
  }
  return '(unknown)';
}

function noteNoAmbient(hint, entry) {
  noAmbient.calls += 1;
  const key = hint === undefined ? '' : String(hint);
  let seen = noAmbient.hints.get(key);
  if (seen === undefined) {
    if (noAmbient.hints.size >= NO_AMBIENT_MAX_HINTS) { noAmbient.overflow += 1; return; }
    seen = 0;
  }
  seen += 1;
  noAmbient.hints.set(key, seen);
  if (seen > CAPTURE_FIRST && seen % SAMPLE_EVERY !== 0) return;
  const site = typeof entry === 'string' ? callSite(currentOrOnly, entry) : callSite(entry);
  const n = noAmbient.sites.get(site);
  if (n !== undefined) { noAmbient.sites.set(site, n + 1); return; }
  if (noAmbient.sites.size >= NO_AMBIENT_MAX_SITES) { noAmbient.overflow += 1; return; }
  noAmbient.sites.set(site, 1);
  console.log(`[tenant] no ambient: ${site}`);
}

/**
 * The ambient tenant; with none, the registry's ONLY tenant (counted — see
 * above), and a throw (code NO_TENANT) when the registry holds more than one.
 * `hint` names the read cheaply (e.g. 'cfg:email_it'); it only steers when a
 * stack is captured. `entry` (lib/tenantDb.tenantFor alone passes one) says
 * where the asker ends: a FUNCTION the read came in through (the site listed
 * is its caller; it must be on the synchronous stack — one that is not lists
 * the read as (unknown)), or a FILE path (the site listed is the first frame
 * outside that file, an `async` frame included).
 */
function currentOrOnly(hint, entry) {
  const t = als.getStore();
  if (t) return t;
  if (byIdMap.size !== 1) {
    const err = new Error(`No tenant in context, and the registry holds ${byIdMap.size} tenants: this read ran outside tenant.run() — enter it from the request's tenant or the job's trusted tenant identity`);
    err.code = 'NO_TENANT';
    throw err;
  }
  if (counting) {
    try { noteNoAmbient(hint, typeof entry === 'function' || typeof entry === 'string' ? entry : currentOrOnly); } catch (_) { /* the tally must never break a read */ }
  }
  return IMPLICIT;
}

/**
 * For lib/taskQueue.js and lib/hookSpool.js ALONE (T7), which must never throw
 * where they ask: the ambient tenant; else, while the registry holds exactly
 * one tenant, that tenant — counted through the same tally as currentOrOnly,
 * under `hint`; else NULL. It is NOT currentOrOnly: with two tenants and no
 * ambient this answers null (the caller then creates no task) where that one
 * throws NO_TENANT. Never throws.
 */
function ambientOrSoleOrNull(hint) {
  const t = als.getStore();
  if (t) return t;
  if (byIdMap.size !== 1) return null;
  if (counting) {
    try { noteNoAmbient(hint, ambientOrSoleOrNull); } catch (_) { /* the tally must never break a caller */ }
  }
  return IMPLICIT;
}

/**
 * Turn the no-ambient tally on (or off) for this process. For server.js, at
 * load. Ignored under jest — see the comment above.
 */
function countNoAmbient(on) {
  if (process.env.JEST_WORKER_ID !== undefined) return;
  counting = !!on;
}

/** The tally so far: { calls, overflow, sites: [[site, stacks seen], …] }, busiest first. A copy. */
function noAmbientSites() {
  return {
    calls: noAmbient.calls,
    overflow: noAmbient.overflow,
    sites: [...noAmbient.sites.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
  };
}

const api = { isTenant, implicit, all, byId, resolveHost, run, current, must, currentOrOnly, ambientOrSoleOrNull, countNoAmbient, noAmbientSites };

// Test seam — registers further tenants so a suite can prove two tenants never
// see each other. It is NOT a production path: the export does not exist
// unless jest is running the process (tests/tenant.test.js pins its absence).
if (process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined) {
  // add: register a tenant. countNoAmbient: turn the no-ambient tally on/off
  // (the public countNoAmbient() is ignored under jest). resetNoAmbient: empty
  // the tally.
  api._test = function _test({ add, countNoAmbient: count, resetNoAmbient } = {}) {
    if (count !== undefined) counting = !!count;
    if (resetNoAmbient) { noAmbient.sites.clear(); noAmbient.hints.clear(); noAmbient.overflow = 0; noAmbient.calls = 0; }
    return add ? make(add) : null;
  };
}

// Frozen: nothing can swap isTenant or resolveHost for a more agreeable one.
module.exports = Object.freeze(api);
