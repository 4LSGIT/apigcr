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
 *            element. The middleware refuses nothing; it only logs a
 *            client-sent host header that disagrees with the raw Host (the
 *            evidence for turning `accept` on).
 *   accept   A request that did not come through the front door is never
 *            refused, whatever its Host (the service's own URL, health
 *            checks, Cloud Tasks, loopback calls). From the front door: a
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
 *            path is on DIRECT_PATHS below; a front-door request for a host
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
 * publicHosts.forTenant(tenant.implicit()), by name. Until the platform has
 * its own database (yc_master, T8) the gate therefore knows the implicit
 * tenant's hosts ONLY: a host that only another tenant holds reads
 * 'unknown' — refused with 421 from the front door, in accept and enforce
 * alike — which is the closed direction. T8 swaps the source for the
 * platform's host → tenant table.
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
 * The request's standing, judged once and kept on the request:
 * { mode, fromDoor }. NEVER throws: if reading the settings throws, the mode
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
  const st = { mode, fromDoor };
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

/** Remove the secret header from everything a later handler could read. */
function dropSecretHeader(req) {
  if (req.headers && HEADER in req.headers) delete req.headers[HEADER];
  const raw = req.rawHeaders;
  if (Array.isArray(raw)) {
    for (let i = raw.length - 2; i >= 0; i -= 2) {
      if (String(raw[i]).toLowerCase() === HEADER) raw.splice(i, 2);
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
      if (st.mode === 'off') {
        noteClientHostHeaders(req);
        return next();
      }
      if (!st.fromDoor) {
        // accept: never refused, whatever the Host — the loopback test is not even asked
        if (st.mode !== 'enforce') return next();
        if (loopback(req) || isDirectPath(req.path)) return next();
        return refuse(res, 403, 'Forbidden');
      }
      // From the front door, accept and enforce alike: only a host we know is served.
      const judge = () => {
        if (kindOfHost(hostOf(req)) !== 'unknown') return next();
        // accept FAILS OPEN with no host list (the first load failed or
        // outlasted the wait): there every row's host reads 'unknown', and
        // a 421 would take the staff's routed app host down with it. The
        // request is served as it was before this check existed. enforce
        // stays closed.
        if (st.mode !== 'enforce' && !hostListKnown()) return next();
        res.set(REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST);
        return refuse(res, 421, 'Misdirected Request');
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
  }
  return { noted, lastMode, notShown };
}

module.exports = {
  HEADER, HOST_HEADER, CLIENT_IP_HEADER, REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST, MODES, DIRECT_PATHS, NOTE_MAX, NOTE_TTL_MS,
  modeOf, isFromFrontDoor, hostOf, hostCandidates, clientIpOf, kindOfHost,
  isDirectPath, isLoopback, sameSecret, noteClientHostHeaders, dropSecretHeader, middleware, _test,
};
