// lib/frontDoor.js
//
/**
 * The front door — the one place that decides whether a request came through
 * the firm's own proxy, and therefore which of its headers may be believed
 * (hosts-routes S4a, ref/plans.md "Front door, hosts and routes").
 *
 * THE PROBLEM. Three request facts are security decisions and all three are
 * client-suppliable on a direct Cloud Run chain:
 *   - the host (`x-original-host`, and `req.hostname`, which under
 *     `trust proxy` prefers `X-Forwarded-Host`) — it picks the public surface
 *     or the staff app (routes/pageLanding.js);
 *   - the client IP (`x-yc-client-ip`, `cf-connecting-ip`) — it is every
 *     rate limiter's key.
 * A proxy in front (the Cloudflare Worker, cloudflare/front-door/) sets them
 * honestly, but the origin can only believe them from that proxy. So the proxy proves itself
 * with a shared secret in the header `x-yc-front-door`, and everything that
 * reads the host or the client IP asks here.
 *
 * SETTINGS — platform-level, not a firm's choice (Fred, 2026-12-08):
 *   the mode               'off' | 'accept' | 'enforce'. THE ENV VAR WINS:
 *                          when FRONT_DOOR_MODE is one of the three words,
 *                          that is the mode and the row is not consulted.
 *                          Only when it is unset, blank or anything else
 *                          does the app_settings row `front_door_mode`
 *                          decide (unset, blank or any other value = 'off';
 *                          SU console only). Why env first: it is there
 *                          before the first settings load, and it can be
 *                          changed with gcloud when the app itself cannot be
 *                          reached — the way out of an `enforce` lockout.
 *                          The row is the no-deploy convenience for off /
 *                          accept. An `enforce` set ONLY by the row has a
 *                          cold-start window: until an instance's first
 *                          settings load lands (and whenever that load
 *                          fails on a fresh instance) the row reads as
 *                          unset and the instance runs 'off'. So the
 *                          crossover sets `enforce` by env.
 *   front_door_secret      the shared secret (app_settings row, kind
 *                          'secret', never served; env FRONT_DOOR_SECRET
 *                          only when the row is blank — the row wins).
 *   front_door_secret_prev the previous one, accepted alongside it so a
 *                          rotation never races the cache or the Worker's
 *                          own deploy. An empty / unset slot matches nothing.
 *                          Stored values are compared trimmed (a pasted
 *                          trailing newline must not lock everything out);
 *                          the header is compared as sent.
 *
 * THE THREE MODES
 *   off      Nothing is trusted BECAUSE of the secret — a correct secret
 *            changes nothing. The host is read as it always was
 *            (x-original-host, else req.hostname), pageLanding's gate keeps
 *            its union rule, the client IP is the last X-Forwarded-For
 *            element. The middleware refuses nothing of the implicit
 *            tenant's (the tenant refusals of WHICH TENANT below are the
 *            only ones, and need a registry that holds another tenant's
 *            name); it only logs a client-sent host header that disagrees
 *            with the raw Host (the evidence for turning `accept` on).
 *   accept   A request that did not come through the front door is never
 *            refused for its Host being unknown (the service's own URL,
 *            health checks, Cloud Tasks, loopback calls) — only when the
 *            name is ANOTHER TENANT'S, a loopback call fails the self-call
 *            rule, or it CLAIMS the door with a secret that does not verify
 *            while a second tenant exists (WHICH TENANT below). From the front door: a
 *            host that is not a public host, a portal host or the app host
 *            is refused (421), as in `enforce` — never the staff app on a
 *            hostname somebody merely pointed at the front door (Fred,
 *            2026-12-10) — but ONLY once this instance holds a host list:
 *            while it holds none (the first load failed or outlasted the
 *            bounded wait, or the table has no active row) the request is
 *            served as before. `accept` never takes the staff's routed app
 *            host down because the list could not be read. The host is
 *            x-original-host (the raw Host when that is missing or blank)
 *            and the client IP is x-yc-client-ip (the Worker's own header:
 *            it copies the visitor's address there), else cf-connecting-ip,
 *            each only when it is an IP address. From anyone else: the
 *            host is the raw `Host` header ONLY — x-original-host and
 *            X-Forwarded-Host are ignored — and the client IP is the last
 *            X-Forwarded-For element, as before; neither client-IP header
 *            is read.
 *   enforce  `accept`, and a request that did not come through the front
 *            door is refused (403) unless it arrived over loopback or its
 *            path is on DIRECT_PATHS below — BEFORE the tenant judgement, so
 *            a direct caller gets the same 403 for a tenant's name, a held
 *            one and an unknown one; a front-door request for a host
 *            that is not a public host, a portal host or the app host is
 *            refused (421) — never the staff app, and with no host list
 *            too (there every row's host reads unknown: closed, where
 *            `accept` is open). For the crossover only: it is
 *            turned on when every host is behind the front door.
 *
 * The secret is compared in constant time, never logged, and the middleware
 * deletes the header from the request once it has been judged, in every
 * mode, so nothing downstream can record or forward it.
 *
 * WHOSE HOSTS, WHOSE SETTINGS (tenancy T3). The gate runs BEFORE a request
 * has a tenant — the host that selects the tenant is only believed once the
 * gate has judged the request — so nothing it reads may come from the
 * ambient. Its mode and secrets, the app_url it compares a host with, and
 * the whole host list (kindOfHost, hostListKnown, the cold-start wait) are
 * PLATFORM reads: firmConfig.platformCfg() and
 * publicHosts.forTenant(tenant.implicit()), by name. kindOfHost therefore
 * knows the implicit tenant's hosts ONLY, and is asked only about a name no
 * other tenant holds (below).
 * AFTER THE ENTRY a request has a tenant, and a reader that wants the kind of
 * its host for THAT tenant asks kindOfHostFor(tenant, host) — the diagnostic
 * route (routes/api.readonly.js) and lib/shellMeta.js, each handing in the
 * tenant server.js entered. For the implicit tenant it is kindOfHost. For any other it reads
 * that tenant's own list and its own app_url setting, by name, and nothing of
 * the platform's: a name of tenant 1 or of a third tenant is 'unknown' there.
 * It fails closed — 'unknown' for no tenant, for a list that is not loaded or
 * holds no row (what the entry answers 503 for), and for a read that throws —
 * never the implicit tenant's answer. The gate and the entry do not call it.
 *
 * WHICH TENANT A REQUEST IS ENTERED AS (tenancy T8c) — tenantVerdict(req),
 * ONE judgement, made twice: by the gate (which refuses) and by the entry
 * server.js mounts directly behind it (tenantEntry, which refuses again and
 * otherwise hands server.js the tenant). The registry says whose a NAME is
 * (lib/tenant.js ownerOfHost: 'tenant' | 'held' | 'none' — tenant 1's names
 * are never in it); this file adds what the registry cannot know. In order,
 * the first that applies decides:
 *   0. A DOOR CLAIM THAT DOES NOT VERIFY. The request carries x-yc-front-door
 *      and it matched no secret (a cold start before the settings load, a
 *      rotation, a forgery), the mode is not 'off', and the process holds
 *      more than one tenant object: 503 + Retry-After, whatever the name.
 *      The name the visitor asked for is in x-original-host, which this
 *      request has not earned; judged on its raw Host (the service's own) it
 *      would be served as tenant 1. With one tenant object nothing changes:
 *      it is judged as any request that is not from the door.
 *   1. A LOOPBACK SELF-CALL. The socket is loopback (isLoopback — the
 *      socket, never req.ip), the request is NOT from the door, and it
 *      carries x-yc-tenant: the ACTIVE tenant with that id (tenant.active():
 *      a suspended tenant is entered by nothing, its own in-flight
 *      self-calls included), if and only if x-yc-tenant-proof is this
 *      process's nonce (lib/loopbackTenant.js: why a loopback socket alone
 *      proves nothing, and who may send the pair). x-yc-tenant with no
 *      proof, a wrong proof, an id that is not an active tenant's, or a
 *      proof with no x-yc-tenant: refused.
 *   2. THE NAME. Which name: tenantHostOf(req) — from the door
 *      x-original-host, else the raw Host; from anyone else, IN EVERY MODE,
 *      the raw Host only (hostOf keeps its mode-'off' reading for
 *      pageLanding; a client-sent x-original-host / X-Forwarded-Host never
 *      SELECTS a tenant).
 *        'tenant' and the request is from the door  → that tenant, when the
 *                 entry's conditions hold (THE ENTRY WAITS below) and the
 *                 name is a row of that tenant's OWN list (THE NAME IS IN
 *                 ITS OWN LIST below). The gate lets it through WITHOUT
 *                 kindOfHost: its own tenant's pageLanding judges public /
 *                 portal / app.
 *        'tenant' and NOT from the door             → refused. A non-implicit
 *                 tenant is served only through the door (or to a proven
 *                 self-call): a Cloud Run domain mapping for a tenant's name
 *                 would otherwise bypass the door in `accept`.
 *        'held'                                     → refused, in every mode,
 *                 from the door or not. Never the implicit tenant: a
 *                 provisioning tenant's host would be served tenant 1's
 *                 staff app.
 *      MODE 'off': nothing is from the door, so NO non-implicit tenant is
 *      served by name at all — and tenant 1 must not be served on another
 *      tenant's name either (the Worker sends the origin's Host and the real
 *      name in x-original-host): if ANY of hostCandidates(req) is 'tenant'
 *      or 'held', refused. There a client-sent header can only restrict. A
 *      local run or a test that wants tenant 2 by name sets a mode and a
 *      test secret.
 *   3. 'none' → the implicit tenant, and the gate's judgement below stands
 *      exactly as before (from the door an unknown host is a 421; not from
 *      the door it is served in `accept` — the service's own URL, the
 *      Scheduler ticks). EXCEPT a loopback request that names no tenant
 *      once the process has made a second tenant object: refused, never a
 *      guess (an automation step fetching 127.0.0.1 is nobody's).
 * A NAME BOTH HOLD. tenant_hosts carries an unkept copy of tenant 1's names,
 * so a name tenant 1 added to its own `hosts` table later is not reserved
 * and another tenant's row may claim it. TENANT 1 KEEPS IT: a name that
 * kindOfHost knows (tenant 1's rows of any role, or the app_url host; a
 * trailing dot on the name is dropped first, as the registry drops it) is
 * 'none' here whatever the registry says, with one error alert per process
 * and claiming tenant (tenant_host_overlap, both ids). That needs tenant 1's
 * list: while its first load is not over, a name the registry gives to a
 * tenant or holds is 'pending' — nobody's yet. The GATE never waits for it
 * (it passes a pending request on, as it does a tenant's own name); the
 * ENTRY waits and judges again, and enters nobody on a verdict that is still
 * pending. A first load that FAILED is over: the list is empty, nothing
 * overlaps, and the registry's answer stands.
 * THE ENTRY WAITS, under ONE bound per request (READY_WAIT_MS), and past it
 * answers 503 + Retry-After — never another tenant, never a half-loaded one:
 *   - for tenant 1's list, on a pending verdict (above);
 *   - for a non-implicit tenant's own host list: loaded AND holding an
 *     active row (an empty or unreadable list is 503 at once — the
 *     hostListKnown analogue: its pageLanding would know none of its names);
 *   - for that tenant's settings: firmConfig.ensureLoaded(tenant) resolved
 *     true (a failed read, or no way to read, is 503 at once; after a
 *     failed read firmConfig starts no other for 5 s — its FAIL_BACKOFF_MS —
 *     so the requests inside that window are 503 at once, with no query).
 * The implicit tenant on a name nobody claims waits for nothing here, as
 * before. A tenant with no usable database account (lib/tenantDb.js:
 * TENANT_DB_UNAVAILABLE) can load neither, so it answers 503.
 * THE NAME IS IN ITS OWN LIST (T8d-3). The registry row gives a name to a
 * tenant; that tenant's own `hosts` table says what the name IS there
 * (public, portal, app), and its pageLanding sends a name it has no row for
 * to the staff shell. So a non-implicit tenant entered BY NAME (via 'host')
 * is entered only when the name is an ACTIVE row of its own list, any role —
 * a registry row left active after the tenant's own row was switched off or
 * removed would otherwise show that tenant's staff login on a client's old
 * hostname. Otherwise the unknown-host 421 (reason host_not_in_tenant_list):
 * with the list loaded the answer is not a matter of time, unlike the 503s
 * above. The name is compared EXACTLY, as that tenant's pageLanding will
 * read it (tenantHostOf: lower-case, no port). The registry also drops
 * trailing dots; the entry does not, for any role — pageLanding would not
 * find the row under the dotted spelling, and tenant 1's gate refuses its
 * own names dotted from the door too. Judged LAST, after every wait and the
 * second verdict (a name the registry moved meanwhile is the 503 of a
 * changed tenant, not this 421), on the list as it then stands. By the
 * ENTRY alone: the gate reads the platform's list only and never another
 * tenant's (WHOSE HOSTS above), as for the three 503s. Asked of every way
 * in but a proven loopback self-call (its Host is the loopback address; the
 * proof names the tenant, no name does) — a way in added later is asked by
 * default. Not asked of the implicit tenant, whose names are judged by the
 * gate as before.
 * WHAT A REFUSAL SHOWS. Every tenant refusal above is the unknown-host 421,
 * to the byte — status, the x-yc-refused value, body; the reason and the
 * tenant id go to the log (one line a minute per reason and tenant). FROM
 * THE DOOR that makes a held name, a suspended tenant's, one its tenant's
 * own list does not hold and an unregistered
 * one the same answer (a live tenant's name is served, or 503 while it
 * cannot be — visible, with a generic body; and an `accept` instance that
 * holds NO tenant-1 host list serves the unregistered name where it refuses
 * the other two, for as long as that lasts). A DIRECT caller (the service's
 * own URL) is told more wherever unknown names are served: in 'off' and
 * 'accept' a raw Host that is a tenant's or a held name gets the 421 where
 * an unregistered one is served as tenant 1 — so it can learn THAT a name is
 * in the registry (not whose, nor its status); in 'accept' a door header
 * that does not verify gets the step-0 503 once a second tenant exists,
 * which shows that one does. 'enforce' answers every direct request the
 * same 403 first and shows nothing.
 * Both tenant headers are deleted from EVERY request by the gate, with the
 * secret: honoured or not, loopback or not, no route, log or forwarder sees
 * one (and the two credential scrubbers — lib/hookCredentialHeaders.js,
 * lib/auth.jwtOrApiKey.js — list the proof beside the secret). With
 * MASTER_DATABASE unset the registry holds no name: every verdict is 'the
 * implicit tenant', and a self-call names tenant 1.
 *
 * LOAD ORDER. lib/rateLimiter.js (required by ~70 files) calls clientIpOf
 * through a lazy require, and this file requires firmConfig / publicHosts
 * inside its functions — nothing here runs or loads anything at module load.
 */
'use strict';

const crypto = require('crypto');
const net = require('net');

const HEADER = 'x-yc-front-door';
/** The host the visitor asked for, as the front door reports it. */
const HOST_HEADER = 'x-original-host';
/**
 * The visitor's address, as the front door reports it. The Worker's own
 * header rather than cf-connecting-ip: what an origin receives in
 * cf-connecting-ip on a Worker subrequest depends on the origin's kind (a
 * non-Cloudflare origin gets what the Worker forwards; another Cloudflare
 * zone gets a fixed Worker address), so the Worker says it itself.
 */
const CLIENT_IP_HEADER = 'x-yc-client-ip';
const MODES = Object.freeze(['off', 'accept', 'enforce']);
// The loopback self-call pair (lib/loopbackTenant.js owns them; spelled here
// so that judging a request that carries neither loads nothing —
// tests/tenantEntry.test.js pins the two files against each other).
const TENANT_HEADER = 'x-yc-tenant';
const TENANT_PROOF_HEADER = 'x-yc-tenant-proof';

const STATE = Symbol('ycFrontDoor');
let lastMode = 'off';          // the last mode read without an error
let warnedAt = 0;              // throttle for the "could not read" log line

// ─────────────────────────────────────────────────────────────
// DIRECT CALLERS — machine callers that reach Cloud Run WITHOUT the front
// door, so `enforce` lets their paths through. Inventory (2026-12-08, from
// lib/taskQueue.js, lib/hookSpool.js, routes/process_jobs.js,
// routes/mailboxIngest.js, routes/internal/hookReplay.js, ref/INFRA_GCP.md §3):
//
//   caller                      path                          its own auth        reaches the service at
//   Cloud Scheduler process-jobs  /process-jobs               x-api-key (jwtOrApiKey)  the run.app URL (INFRA_GCP §3)
//   Cloud Scheduler mailbox-ingest /mailbox-ingest            x-api-key (jwtOrApiKey)  the run.app URL (INFRA_GCP §3)
//   Cloud Tasks yc-jobs         /process-job/<id>             x-api-key = internal key CLOUD_TASKS_TARGET_URL, else app_url
//   Cloud Tasks yc-jobs         /process-domain-event/<id>    x-api-key = internal key CLOUD_TASKS_TARGET_URL, else app_url
//   Cloud Tasks yc-jobs         /process-hook-execution/<id>  x-api-key = internal key CLOUD_TASKS_TARGET_URL, else app_url
//   Cloud Tasks yc-hook-spool   /internal/hook-replay         x-api-key = internal key CLOUD_TASKS_TARGET_URL, else app_url
//
// CLOUD_TASKS_TARGET_URL is not set on the service (lib/taskQueue.js header),
// so the four task paths arrive on their tenant's app_url — through the front
// door once that host is behind it — and their entries here are unused, not
// wrong. Every entry is an EXACT path or an anchored, bounded pattern: never
// a prefix that would admit a route added later. An exemption opens nothing:
// each route still checks its own credential.
// ─────────────────────────────────────────────────────────────
const DIRECT_PATHS = Object.freeze([
  /^\/process-jobs$/,
  /^\/mailbox-ingest$/,
  /^\/process-job\/\d{1,20}$/,
  /^\/process-domain-event\/\d{1,20}$/,
  /^\/process-hook-execution\/\d{1,20}$/,
  /^\/internal\/hook-replay$/,
]);

function isDirectPath(p) {
  return DIRECT_PATHS.some((re) => re.test(p));
}

/**
 * True when the CONNECTION came from this machine — the MCP tools and Casey's
 * api_get call the app's own routes at http://127.0.0.1:<port>. The socket's
 * address, never req.ip: trust proxy derives that from X-Forwarded-For.
 */
function isLoopback(req) {
  const a = req && req.socket && req.socket.remoteAddress;
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function firmConfig() {
  return require('./firmConfig');            // lazy require (see LOAD ORDER)
}

function publicHosts() {
  return require('./publicHosts');           // lazy require (see LOAD ORDER)
}

/**
 * The host list the gate judges by: the PLATFORM's, read for the implicit
 * tenant BY NAME — never the ambient (see WHOSE HOSTS in the header).
 */
function hosts() {
  return publicHosts().forTenant(require('./tenant').implicit());   // lazy require (see LOAD ORDER)
}

/** 'off' | 'accept' | 'enforce' when `raw` is exactly one of them (trimmed, any case), else null. */
function modeWord(raw) {
  const v = raw == null ? '' : String(raw).trim().toLowerCase();
  return v === 'off' || v === 'accept' || v === 'enforce' ? v : null;
}

/**
 * The mode: the env var when it names one (it wins, and needs no settings
 * load), else the settings row, else 'off'. Throws only if firmConfig does.
 */
function readMode() {
  const fromEnv = modeWord(process.env.FRONT_DOOR_MODE);
  if (fromEnv) return fromEnv;
  return modeWord(firmConfig().platformCfg('front_door_mode')) || 'off';
}

/** A stored secret as it is compared: trimmed; not a string → not a secret. */
function stored(v) {
  return typeof v === 'string' ? v.trim() : null;
}

/** Constant-time equality of two non-empty strings. Unequal length = false. */
function sameSecret(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  if (!given || !expected) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function secretMatches(req) {
  const given = req && req.headers ? req.headers[HEADER] : undefined;
  // both slots are always compared: no early exit on the current one
  // (sameSecret answers false for a header that is missing or not a string)
  const fc = firmConfig();
  const cur = sameSecret(given, stored(fc.platformCfg('front_door_secret')));
  const prev = sameSecret(given, stored(fc.platformCfg('front_door_secret_prev')));
  return cur || prev;
}

/**
 * What the request says of a loopback self-call, read BEFORE the gate deletes
 * the two headers: { named, proven, id }. The proof is judged here and not
 * kept — only whether it was this process's nonce. Never throws.
 */
function selfCallOf(req) {
  try {
    const h = (req && req.headers) || {};
    if (!(TENANT_HEADER in h) && !(TENANT_PROOF_HEADER in h)) return NO_SELF_CALL;
    const proven = require('./loopbackTenant').proves(h[TENANT_PROOF_HEADER]);   // lazy require (see LOAD ORDER)
    const id = h[TENANT_HEADER];
    return Object.freeze({ named: true, proven, id: typeof id === 'string' ? id : '' });
  } catch (_) {
    return UNREADABLE_SELF_CALL;   // headers that cannot be read name a tenant and prove nothing: refused on loopback
  }
}
const NO_SELF_CALL = Object.freeze({ named: false, proven: false, id: '' });
const UNREADABLE_SELF_CALL = Object.freeze({ named: true, proven: false, id: '' });

/**
 * The request's standing, judged once and kept on the request:
 * { mode, fromDoor, claimedDoor, self }. NEVER throws: if reading the settings throws, the mode
 * is the last one read and the secret is not a match. (That covers a throw
 * only. A settings cache that is merely empty — a cold instance, a failed
 * first load — does not throw: the row reads as unset. The env var is what
 * holds a mode through that; see SETTINGS above.)
 */
function stateOf(req) {
  const have = req && req[STATE];
  if (have) return have;
  let mode;
  let fromDoor = false;
  try {
    mode = readMode();
    lastMode = mode;
    if (mode !== 'off') fromDoor = secretMatches(req);
  } catch (err) {
    mode = mode || lastMode;
    if (Date.now() - warnedAt > 60000) {
      warnedAt = Date.now();
      console.error('[frontDoor] could not read the front-door settings — treating the request as not from the front door:', err && err.message);
    }
  }
  // The request CLAIMS the door — it carries the secret header — and the claim
  // did not verify (a wrong secret, a cold instance that has not read its
  // secrets yet, settings that threw). Only where a door exists (not 'off').
  let carried = false;
  try { carried = !!(req && req.headers && HEADER in req.headers); } catch (_) { carried = true; }
  const st = { mode, fromDoor, claimedDoor: mode !== 'off' && carried && !fromDoor, self: selfCallOf(req) };
  try {
    Object.defineProperty(req, STATE, { value: st, enumerable: false, configurable: true });
  } catch (_) { /* a frozen request object: judged again on the next call */ }
  return st;
}

/** The configured mode for this request: 'off' | 'accept' | 'enforce'. */
function modeOf(req) {
  return stateOf(req).mode;
}

/** True iff the mode is not 'off' and the request carried the current or the previous secret. */
function isFromFrontDoor(req) {
  return stateOf(req).fromDoor;
}

function rawHost(req) {
  const h = req && req.headers ? req.headers.host : '';
  return typeof h === 'string' ? h : '';
}

function originalHost(req) {
  const h = req && req.headers ? req.headers[HOST_HEADER] : '';
  return typeof h === 'string' && h.trim() ? h : '';
}

/**
 * The host this request is for, lower-case without a port.
 *   off              — x-original-host, else req.hostname (X-Forwarded-Host
 *                      aware): what routes/pageLanding.js's effectiveHost
 *                      always returned. Client-suppliable; nothing that is an
 *                      access decision may rest on it alone.
 *   accept / enforce — from the front door: x-original-host, else the raw
 *                      Host. From anyone else: the raw Host only.
 */
function hostOf(req) {
  const st = stateOf(req);
  if (st.mode === 'off') {
    const raw = req.headers['x-original-host'] || req.hostname || '';
    return String(raw).toLowerCase().replace(/:\d+$/, '');
  }
  const norm = publicHosts().normalize;
  if (st.fromDoor) return norm(originalHost(req) || rawHost(req));
  return norm(rawHost(req));
}

/**
 * The name that may SELECT a tenant, lower-case without a port: from the
 * front door (accept / enforce) x-original-host, else the raw Host; from
 * anyone else, in EVERY mode — 'off' included — the raw Host only. Not
 * hostOf: in 'off' that one reads a client-sent x-original-host, which is
 * right for pageLanding's union rule and never for choosing a tenant.
 */
function tenantHostOf(req) {
  const st = stateOf(req);
  const norm = publicHosts().normalize;
  if (st.mode !== 'off' && st.fromDoor) return norm(originalHost(req) || rawHost(req));
  return norm(rawHost(req));
}

/**
 * Every host name the public / app gate must consider (raw header values —
 * the caller normalizes). 'off': the union of all three client-reachable
 * names, so a forged header can only restrict (pageLanding's union rule).
 * Otherwise the one true host: the headers nobody else may set are either
 * believed (the front door) or not read at all.
 */
function hostCandidates(req) {
  const st = stateOf(req);
  if (st.mode === 'off') {
    return [
      req.headers['x-original-host'],
      String(req.headers['x-forwarded-host'] || '').split(',')[0],
      req.headers.host,
    ];
  }
  if (st.fromDoor) return [originalHost(req) || rawHost(req)];
  return [rawHost(req)];
}

/** The last X-Forwarded-For element (the one Google's front end appends), else req.ip. */
function forwardedIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const parts = String(xff).split(',');
    const last = parts[parts.length - 1].trim();
    if (last) return last;
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/** A header's value when it is one IP address (trimmed), else ''. */
function ipHeader(req, name) {
  const v = req.headers[name];
  const ip = typeof v === 'string' ? v.trim() : '';
  return ip && net.isIP(ip) ? ip : '';
}

/**
 * The client IP, for rate-limit keys. From the front door: x-yc-client-ip
 * when it is an IP address, else cf-connecting-ip when that is one.
 * Otherwise — and for everyone else — the last X-Forwarded-For element:
 * either header from a request that did not prove itself is a header the
 * client chose, and is not read.
 */
function clientIpOf(req) {
  if (stateOf(req).fromDoor) {
    const ip = ipHeader(req, CLIENT_IP_HEADER) || ipHeader(req, 'cf-connecting-ip');
    if (ip) return ip;
  }
  return forwardedIp(req);
}

/** The host of the `app_url` setting, normalized ('' when unset). */
function appUrlHost() {
  return publicHosts().normalize(firmConfig().platformCfg('app_url'));
}

/**
 * 'public' — an active public row of `hosts`; 'portal' — an active row with
 * role 'portal' (a client-portal host: routes/pageLanding.js serves only the
 * portal there); 'app' — the host of the app_url setting or an active row
 * with role 'app'; else 'unknown'.
 */
function kindOfHost(host) {
  const ph = hosts();
  const h = publicHosts().normalize(host);
  if (!h) return 'unknown';
  if (ph.list().includes(h)) return 'public';
  if (ph.isPortal(h)) return 'portal';
  if (h === appUrlHost() || ph.appHosts().includes(h)) return 'app';
  return 'unknown';
}

/**
 * kindOfHost for a request that HAS a tenant (the header's WHOSE HOSTS): the
 * kind of `host` among the hosts of `t`. The implicit tenant: kindOfHost,
 * unchanged. Another tenant: its own rows and its own app_url, the same
 * order — and 'unknown' while its list is not loaded or holds no row, for
 * anything that is not a registry tenant, and for a read that throws.
 */
function kindOfHostFor(t, host) {
  const reg = registry();
  if (!reg.isTenant(t)) return 'unknown';
  if (t === reg.implicit()) return kindOfHost(host);
  try {
    const own = publicHosts().forTenant(t);   // THAT tenant's list, by name
    if (!listKnown(own)) return 'unknown';          // not loaded yet, or no active row: the entry's 503
    const h = publicHosts().normalize(host);
    if (!h) return 'unknown';
    if (own.list().includes(h)) return 'public';
    if (own.isPortal(h)) return 'portal';
    if (own.appHosts().includes(h) || h === publicHosts().normalize(firmConfig().cfgFor(t, 'app_url'))) return 'app';
    return 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

/**
 * True when this instance holds a host list: a load has landed at least one
 * active row of any role. False before the first good load — and for a table
 * with no active row, which reads the same from here. Only `accept` asks: it
 * refuses an unknown host on what the list says, never on its absence.
 */
function hostListKnown() {
  const ph = hosts();
  return ph.list().length > 0 || ph.appHosts().length > 0 || ph.portalHosts().length > 0;
}

// ── mode 'off': note client-sent host headers ────────────────────────────
// Before `accept` is turned on, Fred needs to know whether anything
// legitimate still sends x-original-host / X-Forwarded-Host (the interim
// booking Worker does not): `accept` stops reading them. ONE line per
// distinct (Host, header NAME) per hour, showing the first value seen that
// hour, over a bounded map. The value is not part of the key: it is the
// client's to vary, and 200 random ones would fill the map and silence a
// real sender for the hour. (The Host is the client's too, but Google's
// front end only routes a Host mapped to the service.) When the map is full
// of live keys the pairs that find no room are COUNTED, and the count is
// logged once an hour.
const NOTE_TTL_MS = 60 * 60 * 1000;
const NOTE_MAX = 200;
const noted = new Map();       // `${host}|${header name}` → epoch ms of its log line
let notShown = 0;              // pairs that found the map full since the last count line
let notShownAt = 0;            // epoch ms of the last count line

/** At most one count line an hour, and only when something was left out. */
function reportNotShown(now) {
  if (!notShown || now - notShownAt < NOTE_TTL_MS) return;
  console.log(`[frontDoor] ${notShown} more client-sent host header pairs not shown (the log keeps ${NOTE_MAX} an hour)`);
  notShown = 0;
  notShownAt = now;
}

/** A header value made safe for one log line: host characters only, bounded. */
function forLog(v) {
  return String(v).slice(0, 100).toLowerCase().replace(/[^a-z0-9.:_\-\[\]]/g, '?');
}

function noteClientHostHeaders(req, now = Date.now()) {
  const h = req.headers;
  const xoh = h['x-original-host'];
  const xfh = h['x-forwarded-host'];
  if (xoh === undefined && xfh === undefined) return;
  const norm = publicHosts().normalize;
  const host = norm(rawHost(req));
  for (const [name, value] of [['x-original-host', xoh], ['x-forwarded-host', xfh]]) {
    if (value === undefined) continue;
    const sent = norm(String(value).split(',')[0]);
    if (sent === host) continue;
    reportNotShown(now);
    const key = `${forLog(host)}|${name}`;
    const at = noted.get(key);
    if (at !== undefined && now - at < NOTE_TTL_MS) continue;
    if (noted.size >= NOTE_MAX) {
      for (const [k, t] of noted) if (now - t >= NOTE_TTL_MS) noted.delete(k);
      if (noted.size >= NOTE_MAX) {            // full of live keys: count it, say so once an hour
        notShown += 1;
        reportNotShown(now);
        continue;
      }
    }
    noted.set(key, now);
    console.log(`[frontDoor] client-sent host header: Host=${forLog(host)} ${name}=${forLog(sent)} (read today; ignored once front_door_mode is accept)`);
  }
}

const DROPPED_HEADERS = Object.freeze([HEADER, TENANT_HEADER, TENANT_PROOF_HEADER]);

/**
 * Remove the secret header — and the two loopback self-call headers (T8c) —
 * from everything a later handler could read. stateOf(req) has read all
 * three by the time the gate calls this.
 */
function dropSecretHeader(req) {
  if (req.headers) {
    for (const name of DROPPED_HEADERS) if (name in req.headers) delete req.headers[name];
  }
  const raw = req.rawHeaders;
  if (Array.isArray(raw)) {
    for (let i = raw.length - 2; i >= 0; i -= 2) {
      if (DROPPED_HEADERS.includes(String(raw[i]).toLowerCase())) raw.splice(i, 2);
    }
  }
}

function refuse(res, status, text) {
  res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text);
}

// On the refusal of an unknown host, and on no other answer: a name of ours.
// scripts/frontDoor.js reads it, without a key, to tell THIS app's 421 from
// any other server's before it turns a client's hostname on (a copy there,
// pinned by tests/frontDoorScript.test.js — change both in one slice).
const REFUSAL_HEADER = 'x-yc-refused';
const REFUSAL_UNKNOWN_HOST = 'unknown-host';

const READY_WAIT_MS = 3000;    // a cold instance: wait this long for the first host list
function hostsReady(waitMs) {
  let timer;
  const bound = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
  return Promise.race([hosts().ready(), bound]).finally(() => clearTimeout(timer));
}

// ── which tenant (tenancy T8c — WHICH TENANT A REQUEST IS ENTERED AS) ─────
const SELF_ID_RE = /^[1-9][0-9]{0,15}$/;
const RETRY_AFTER_S = 2;       // the 503 of a tenant whose host list is not loaded yet
const overlapAlerted = new Set();   // claiming tenant ids already alerted for a name tenant 1 also holds (per process)
const REFUSAL_LOG_MS = 60 * 1000;
const REFUSAL_LOG_MAX = 200;
const refusalLogged = new Map();    // `${reason}|${tenant id}` → epoch ms of its last log line

function registry() {
  return require('./tenant');                // lazy require (see LOAD ORDER)
}

/** The registry id a claim names: a served tenant's, or a held name's. */
function claimantId(owner) {
  return owner.kind === 'tenant' ? owner.tenant.id : owner.tenantId;
}

/** One error alert per process and claiming tenant: a name tenant 1's own list holds too. Never throws. */
function noteOverlap(name, owner) {
  const id = claimantId(owner);
  if (overlapAlerted.has(id)) return;
  overlapAlerted.add(id);
  const one = registry().implicit().id;
  try {
    console.error(`[frontDoor] ${forLog(name)} is in tenant_hosts for tenant ${id} and in tenant ${one}'s own host list — tenant ${one} keeps it`);
    require('./alerting').alert(require('./platformDb').platformDb(), {   // lazy requires (see LOAD ORDER)
      source: 'app',
      kind: 'tenant_host_overlap',
      group_key: `tenant_host_overlap:${id}`,
      severity: 'error',
      title: `A host name of tenant ${id} is also served by tenant ${one}`,
      message:
        `tenant_hosts gives a name to tenant ${id} that tenant ${one}'s own host list (its hosts table, or its app_url) also holds. ` +
        `Tenant ${one} keeps serving it; tenant ${id}'s claim on that name is ignored until one of the two rows is removed.`,
      context: { code: 'tenant_host_overlap', tenant_id: id, incumbent_tenant_id: one },
    });
  } catch (e) {
    console.error('[frontDoor] could not raise the tenant_host_overlap alert:', e && e.code);
  }
}

/**
 * The registry's answer for a name, less what tenant 1 keeps: a name the
 * implicit tenant's own list holds (A NAME BOTH HOLD in the header) is 'none'.
 */
function claimOn(name) {
  const owner = registry().ownerOfHost(name);
  if (owner.kind === 'none') return owner;
  // Tenant 1's list is not in yet: whether tenant 1 holds the name too cannot
  // be known. Not the registry's answer by default — the entry waits for it.
  if (!hosts().isReady()) return CLAIM_PENDING;
  // ownerOfHost compares without trailing dots; publicHosts.normalize keeps them
  if (kindOfHost(String(name).replace(/\.+$/, '')) !== 'unknown') {
    noteOverlap(name, owner);
    return NO_CLAIM;
  }
  return owner;
}
const NO_CLAIM = Object.freeze({ kind: 'none' });
const CLAIM_PENDING = Object.freeze({ kind: 'pending' });
const PENDING = Object.freeze({ kind: 'pending', reason: 'incumbent_host_list_not_loaded' });

const refusal = (reason, owner, name) => ({
  kind: 'refuse', reason, tenantId: owner ? claimantId(owner) : null, name: name === undefined ? null : name,
});

/**
 * Which tenant this request is entered as — the header's WHICH TENANT, in
 * its order: { kind: 'implicit', tenant } | { kind: 'tenant', tenant, via:
 * 'loopback' | 'host' } | { kind: 'refuse', reason, tenantId, name } (the
 * 421) | { kind: 'unavailable', reason } (a 503 + Retry-After) | { kind:
 * 'pending', reason } (a name some tenant claims, while tenant 1's own list
 * is not loaded: the gate passes it on, the entry waits and judges again).
 * Synchronous; reads the registry's last installed load and, only for a name
 * some tenant holds, tenant 1's host list as this instance has it. It can
 * throw only if those reads do: the gate then fails as it always has for its
 * own errors, and the entry refuses (503) — never the implicit tenant.
 */
function tenantVerdict(req, { loopback = isLoopback } = {}) {
  const st = stateOf(req);
  const reg = registry();
  // The socket is asked only where its answer can change the verdict: a
  // request that names a tenant, or a registry that holds a second one.
  const onLoopback = () => !st.fromDoor && !!loopback(req);
  // 0. a door claim that did not verify, with more than one tenant to choose
  //    between: the name the visitor asked for is in a header this request has
  //    not earned, and its raw Host (the service's own) is nobody's — it would
  //    be served as tenant 1 whatever was asked. Usually a cold start: 503.
  if (st.claimedDoor && reg.soleOrNull() === null) return { kind: 'unavailable', reason: 'door_claim_unverified' };
  // 1. a loopback self-call
  if (st.self.named && onLoopback()) {
    if (!st.self.proven) return refusal('self_call_unproven');
    const id = SELF_ID_RE.test(st.self.id) ? Number(st.self.id) : null;
    const t = id === null ? null : reg.active().find((x) => x.id === id) || null;   // active: a suspended tenant is entered by nothing
    return t ? { kind: 'tenant', tenant: t, via: 'loopback' } : refusal('self_call_not_an_active_tenant');
  }
  // 2. the name
  const norm = publicHosts().normalize;
  if (st.mode === 'off') {
    let pending = false;
    for (const candidate of hostCandidates(req)) {
      const name = norm(candidate);
      const owner = claimOn(name);
      if (owner.kind === 'pending') { pending = true; continue; }
      if (owner.kind !== 'none') return refusal('owned_name_in_mode_off', owner, name);
    }
    if (pending) return PENDING;
  } else {
    const name = tenantHostOf(req);
    const owner = claimOn(name);
    if (owner.kind === 'pending') return PENDING;
    if (owner.kind === 'held') return refusal('held_name', owner, name);
    if (owner.kind === 'tenant') {
      if (!st.fromDoor) return refusal('tenant_name_not_from_door', owner, name);
      return { kind: 'tenant', tenant: owner.tenant, via: 'host' };
    }
  }
  // 3. nobody's name: the implicit tenant — but never a guess for a loopback call that named nobody
  if (reg.soleOrNull() === null && onLoopback()) return refusal('loopback_call_names_no_tenant');
  return { kind: 'implicit', tenant: reg.implicit() };
}

/** The server log's line for a refusal: at most one a minute per reason and tenant. Never throws. */
function logRefusal(verdict, where, now = Date.now()) {
  try {
    const status = verdict.kind === 'refuse' ? 421 : 503;
    const tenantId = verdict.tenantId === undefined ? null : verdict.tenantId;
    const name = verdict.name === undefined ? null : verdict.name;
    const key = `${verdict.reason}|${tenantId === null ? '' : tenantId}`;
    const at = refusalLogged.get(key);
    if (at !== undefined && now - at < REFUSAL_LOG_MS) return;
    if (refusalLogged.size >= REFUSAL_LOG_MAX) {
      for (const [k, t] of refusalLogged) if (now - t >= REFUSAL_LOG_MS) refusalLogged.delete(k);
      if (refusalLogged.size >= REFUSAL_LOG_MAX) return;
    }
    refusalLogged.set(key, now);
    console.warn(`[frontDoor] refused (${status}) at the ${where}: ${verdict.reason}` +
      `${tenantId === null ? '' : `, tenant ${tenantId}`}${name === null ? '' : `, host ${forLog(name)}`}`);
  } catch (_) { /* a log line must never change an answer */ }
}

/**
 * The refusal of an unknown host — and, being the SAME function, of every
 * tenant refusal: one answer, to the byte. The only place the header is set.
 */
function refuseMisdirected(res) {
  res.set(REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST);
  return refuse(res, 421, 'Misdirected Request');
}

function refuseUnavailable(res) {
  res.set('Retry-After', String(RETRY_AFTER_S));
  return refuse(res, 503, 'Service Unavailable');
}

/**
 * `promise`, bounded by the clock time `end`: { done: true, value } when it
 * resolved first, { done: false } when the bound passed or it rejected.
 * Never rejects, and leaves no unhandled rejection behind.
 */
function within(promise, end) {
  let timer;
  const bound = new Promise((resolve) => { timer = setTimeout(() => resolve({ done: false }), Math.max(0, end - Date.now())); });
  const settled = Promise.resolve(promise).then((value) => ({ done: true, value }), () => ({ done: false }));
  return Promise.race([settled, bound]).finally(() => clearTimeout(timer));
}

/** hostListKnown, for any tenant's list: a load has landed at least one active row of any role. */
function listKnown(list) {
  return list.list().length > 0 || list.appHosts().length > 0 || list.portalHosts().length > 0;
}

/**
 * Is `name` an active row of this list, any role — as its tenant's
 * pageLanding will read the name (the header's THE NAME IS IN ITS OWN LIST)?
 * Exact: a name with trailing dots is no row's.
 */
function listHolds(list, name) {
  return list.list().includes(name) || list.portalHosts().includes(name) || list.appHosts().includes(name);
}

/**
 * The request entry, for server.js ALONE, mounted directly behind the gate:
 * enterTenant(req, res, enter) calls enter(tenant) — once — with the tenant
 * the request is entered as, or answers the request itself and never calls
 * it: the 421 of a refusal (the gate has normally sent it already; this is
 * the same judgement made again), or 503 + Retry-After while a non-implicit
 * tenant's host list has not finished its first load, or when the verdict
 * could not be reached at all. It never falls back to the implicit tenant.
 *
 * A non-implicit tenant is entered only when publicHosts.forTenant(t) has
 * finished its first load AND holds at least one active row (a load that
 * failed leaves an empty list: its pageLanding would serve its staff app on
 * its public and portal hosts), and its settings have been read from its
 * database (firmConfig.ensureLoaded). And a name some tenant claims is
 * judged only once tenant 1's own list is in (A NAME BOTH HOLD). All of it
 * inside ONE wait bounded by `readyWaitMs`; past it, or on a failed load,
 * 503 + Retry-After. The verdict is taken again after the wait. Entered by
 * NAME, it is entered only when that name is an active row of its own list
 * (THE NAME IS IN ITS OWN LIST): else the 421, judged last.
 *
 * Options are test seams, as the gate's: `loopback(req)`, `readyWaitMs`.
 */
function tenantEntry({ loopback = isLoopback, readyWaitMs = READY_WAIT_MS } = {}) {
  return function enterTenant(req, res, enter) {
    const failed = (err) => {
      console.error('[frontDoor] tenant entry error:', err && (err.code || err.message));
      if (!res.headersSent) refuseUnavailable(res);
    };
    /** Answers the request for a verdict that enters nobody → true; else false. */
    const answered = (verdict) => {
      if (verdict.kind === 'refuse') { logRefusal(verdict, 'entry'); refuseMisdirected(res); return true; }
      if (verdict.kind === 'unavailable' || verdict.kind === 'pending') { logRefusal(verdict, 'entry'); refuseUnavailable(res); return true; }
      return false;
    };
    const unavailable = (reason, t) => {
      logRefusal({ kind: 'unavailable', reason, tenantId: t ? t.id : null }, 'entry');
      return refuseUnavailable(res);
    };
    try {
      const first = tenantVerdict(req, { loopback });
      // The implicit tenant, with nothing to wait for: entered here and now, as it always was.
      if (first.kind === 'implicit' || (first.kind === 'tenant' && first.tenant === registry().implicit())) return enter(first.tenant);
      if (first.kind !== 'pending' && answered(first)) return undefined;
      return (async () => {
        const end = Date.now() + readyWaitMs;          // ONE bound for everything this request waits for
        let verdict = first;
        if (verdict.kind === 'pending') {
          // A name some tenant claims, and tenant 1's own list not in: wait for it, judge again.
          await within(hosts().ready(), end);
          verdict = tenantVerdict(req, { loopback });
        }
        if (answered(verdict)) return undefined;       // still pending → 503
        const t = verdict.tenant;
        if (verdict.kind === 'implicit' || t === registry().implicit()) return enter(t);
        // A non-implicit tenant: its host list loaded AND holding a row, its settings read.
        const list = publicHosts().forTenant(t);       // THAT tenant's list, by name
        if (!list.isReady() && !(await within(list.ready(), end)).done) return unavailable('tenant_host_list_not_loaded', t);
        if (!listKnown(list)) return unavailable('tenant_host_list_empty', t);
        const settings = await within(firmConfig().ensureLoaded(t), end);
        if (!settings.done || settings.value !== true) return unavailable('tenant_settings_not_loaded', t);
        const again = tenantVerdict(req, { loopback });   // the registry may have moved while this request waited
        if (answered(again)) return undefined;
        if (again.kind !== 'tenant' || again.tenant !== t) return unavailable('tenant_changed_while_waiting', t);
        // The name must be a row of this list as it stands NOW — asked of every way in but a proven self-call.
        if (again.via !== 'loopback') {
          const name = tenantHostOf(req);
          if (!listHolds(list, name)) { answered({ kind: 'refuse', reason: 'host_not_in_tenant_list', tenantId: t.id, name }); return undefined; }
        }
        return enter(t);
      })().catch(failed);
    } catch (err) {
      return failed(err);
    }
  };
}

/**
 * The gate, mounted in server.js right after `trust proxy` — before anything
 * that reads the host, keys a limiter on the client IP or records request
 * headers. Fails safe on its own errors: in 'off' / 'accept' the request goes
 * on (an error while judging a front-door request's host included); in
 * 'enforce' it is refused (503), never served.
 *
 * Options are test seams: `loopback(req)` replaces isLoopback (every jest
 * request arrives over loopback), `readyWaitMs` the cold-start bound.
 */
function middleware({ loopback = isLoopback, readyWaitMs = READY_WAIT_MS } = {}) {
  return function frontDoorGate(req, res, next) {
    const st = stateOf(req);                   // never throws
    const failed = (err) => {
      console.error('[frontDoor] middleware error:', err && err.message);
      if (st.mode === 'enforce') return refuse(res, 503, 'Service Unavailable');
      return next();
    };
    try {
      dropSecretHeader(req);
      // The socket is asked at most once per request, and only where its answer matters.
      let asked;
      const onLoopback = () => (asked === undefined ? (asked = !!loopback(req)) : asked);
      // enforce: a request that did not come through the door, is not a
      // loopback call and is not on a direct path is the 403 it always was —
      // BEFORE the tenant judgement, so a direct caller cannot tell a name
      // some tenant holds (421) from one nobody does.
      if (st.mode === 'enforce' && !st.fromDoor && !onLoopback() && !isDirectPath(req.path)) return refuse(res, 403, 'Forbidden');
      // T8c: whose request it is, before anything is let through — a name
      // that is held, a tenant's name that did not come through the door, a
      // self-call that proves nothing, a door claim that did not verify.
      // Before the mode-'off' return and before accept's "never refused": a
      // refused request reaches no compression, no entry, no handler.
      const verdict = tenantVerdict(req, { loopback: onLoopback });
      if (verdict.kind === 'refuse') {
        logRefusal(verdict, 'gate');
        return refuseMisdirected(res);
      }
      if (verdict.kind === 'unavailable') {
        logRefusal(verdict, 'gate');
        return refuseUnavailable(res);
      }
      if (st.mode === 'off') {
        noteClientHostHeaders(req);
        return next();
      }
      // accept: never refused for an unknown Host (the tenant refusals are
      // above) — the loopback test is not even asked. enforce: the 403 was
      // answered above; what is left came over loopback or on a direct path.
      if (!st.fromDoor) return next();
      // Another tenant's own name, from the front door: its tenant's
      // pageLanding judges public / portal / app with that tenant's list.
      // Not kindOfHost (it knows tenant 1's names only). And a name whose
      // owner cannot be told yet (tenant 1's list is not in): passed on — the
      // entry waits for that list and judges; it never enters on a guess.
      if (verdict.kind === 'pending' || (verdict.kind === 'tenant' && verdict.via === 'host')) return next();
      // From the front door, accept and enforce alike: only a host we know is served.
      const judge = () => {
        if (kindOfHost(hostOf(req)) !== 'unknown') return next();
        // accept FAILS OPEN with no host list (the first load failed or
        // outlasted the wait): there every row's host reads 'unknown', and
        // a 421 would take the staff's routed app host down with it. The
        // request is served as it was before this check existed. enforce
        // stays closed.
        if (st.mode !== 'enforce' && !hostListKnown()) return next();
        return refuseMisdirected(res);
      };
      if (hosts().isReady()) return judge();
      // Cold start only: with no host list every public host reads 'unknown'.
      return hostsReady(readyWaitMs).then(judge).catch(failed);
    } catch (err) {
      return failed(err);
    }
  };
}

/** Test seam. Not for production use. */
function _test({ reset } = {}) {
  if (reset) {
    lastMode = 'off';
    warnedAt = 0;
    noted.clear();
    notShown = 0;
    notShownAt = 0;
    overlapAlerted.clear();
    refusalLogged.clear();
  }
  return { noted, lastMode, notShown };
}

module.exports = {
  HEADER, HOST_HEADER, CLIENT_IP_HEADER, TENANT_HEADER, TENANT_PROOF_HEADER, REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST, MODES, DIRECT_PATHS, NOTE_MAX, NOTE_TTL_MS,
  READY_WAIT_MS, RETRY_AFTER_S,
  modeOf, isFromFrontDoor, hostOf, tenantHostOf, hostCandidates, clientIpOf, kindOfHost, kindOfHostFor,
  isDirectPath, isLoopback, sameSecret, noteClientHostHeaders, dropSecretHeader, tenantVerdict, tenantEntry, middleware, _test,
};
