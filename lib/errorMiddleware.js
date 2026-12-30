// lib/errorMiddleware.js
//
// Express 4-arg error middleware. Mounted in server.js AFTER the route
// readdirSync loop. A factory, like pageHostMiddleware; it takes no pool (see
// WHERE THE ALERT GOES below).
//
// ROLE (post Slice 3b): stash-and-respond. Alerting on 5xx responses is
// owned by lib/responseObserver.js, which sees EVERY outgoing 5xx — the
// slice-3 limitation (routes that try/catch internally and res.status(500)
// themselves never reach a 4-arg handler) is history. This handler's job:
//   - 4xx from the body parsers (CLIENT_BODY_ERROR_TYPES) → answer here:
//     JSON {error}, plus ONE structured WARNING log line with no stack.
//     Express's default handler would console.error the full stack, and
//     GCP Error Reporting opens a "New error" group for every stack on
//     stderr — so anyone could page IT with a crafted request (2026-11-05:
//     a scanner POSTing brotli bodies to /webhook and /api/webhook raised
//     "UnsupportedMediaTypeError: unsupported content encoding "br"").
//     The log line carries what the stack never had (path, content-type,
//     content-encoding, UA, IP), so a real sender we reject is still
//     findable in Cloud Logging: jsonPayload.clientBodyError.type.
//   - Any other 4xx → delegate to Express default (unchanged).
//   - 5xx → stash err stack on res.locals._errStack so the observer's
//     finish handler emits ONE alert enriched with the stack instead of
//     just the generic body; respond 500 if headers haven't gone out.
//   - Direct alert() ONLY when the observer can't cover it:
//       (a) headersSent — finish may already have fired (or fire) without
//           our stack; worst case is a near-duplicate dedup'd by group_key,
//           never a missed event.
//       (b) response never wrapped (res.locals._observed unset) — error
//           thrown in middleware mounted BEFORE the observer (pageHost,
//           static, body-parser 5xx). No finish listener exists, so without
//           this branch the event would vanish.
//
// STORM CAP — per-instance, in-memory, DELIBERATE: after 20 alert() calls
// for one routeKey in one clock hour, one 'route_500_suppressed' alert is
// emitted and the rest of the hour is silent. The mechanism lives here and
// is exported; responseObserver imports it so both emitters share one
// per-routeKey budget (observer → this file → alerting, no require cycle).
// In-memory means worst case is cap × Cloud Run instance count (max 3
// today) — acceptable; a DB-backed cap would put a query on the error path
// for no real gain.
// PER TENANT (T8d-3): the budget is one per tenant and route — one firm's
// storm never spends another's, nor the platform's. The implicit tenant's
// budget is keyed by the bare routeKey, as it always was.

const { alert } = require('./alerting');

const STORM_CAP = 20;
const stormState = new Map(); // routeKey (the implicit tenant) | `t<id>:<route code>` (any other) -> { hourBucket, count }

// The 4xx `type`s body-parser 1.x (and raw-body under it) attaches — every
// one is a malformed or unacceptable REQUEST, triggerable by any client.
// Their 5xx siblings (stream.encoding.set, stream.not.readable) are server
// bugs and never match: the status < 500 check comes first.
const CLIENT_BODY_ERROR_TYPES = new Set([
  'encoding.unsupported',          // Content-Encoding not gzip/deflate/identity (br, zstd)
  'charset.unsupported',
  'entity.parse.failed',           // malformed JSON / urlencoded
  'entity.too.large',
  'entity.verify.failed',
  'request.aborted',
  'request.size.invalid',
  'parameters.too.many',
  'querystring.parse.rangeError',
]);

const LOG_FIELD_MAX = 300;
const clip = (v) => (v == null ? null : String(v).slice(0, LOG_FIELD_MAX));

/**
 * One structured line for Cloud Logging (a JSON line on stderr is parsed
 * into jsonPayload, `severity` honored). No stack, so Error Reporting never
 * groups it. Deliberately absent: the query string (some routes carry
 * tokens there), err.message (a JSON parse error quotes the body) and
 * err.body (body-parser attaches the whole raw body to parse errors).
 */
function logClientBodyError(err, req, status) {
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  const entry = {
    severity: 'WARNING',
    message: `[client-body] ${status} ${err.type} ${req.method} ${clip(path)}`,
    clientBodyError: {
      status,
      type: err.type,
      method: req.method,
      path: clip(path),
      contentType: clip(req.headers['content-type']),
      contentEncoding: clip(req.headers['content-encoding']),
      contentLength: clip(req.headers['content-length']),
      userAgent: clip(req.headers['user-agent']),
      ip: clip(req.ip),
    },
  };
  console.warn(JSON.stringify(entry));
}

/**
 * Stable grouping key. Matched route → baseUrl + route.path (already
 * parameterized, e.g. /api/cases/:id). No matched route (error thrown in
 * middleware before routing) → req.path with purely-numeric segments
 * replaced by ':id' so /case/123 and /case/456 group together.
 */
function normalizeRouteKey(req) {
  if (req.route?.path) return (req.baseUrl || '') + req.route.path;
  const p = (req.path || (req.originalUrl || '').split('?')[0] || '/');
  return p.split('/').map(s => (/^\d+$/.test(s) ? ':id' : s)).join('/') || '/';
}

/**
 * Returns 'pass' (alert normally), 'final' (emit the one suppression alert), or 'silent'.
 * `key` is the budget's name: a routeKey for the implicit tenant, raise5xx's
 * `t<id>:<route code>` for any other.
 */
function stormCheck(key) {
  const hourBucket = Math.floor(Date.now() / 3600000);
  let s = stormState.get(key);
  if (!s || s.hourBucket !== hourBucket) {
    s = { hourBucket, count: 0 };
    stormState.set(key, s);
  }
  s.count++;
  if (s.count <= STORM_CAP) return 'pass';
  if (s.count === STORM_CAP + 1) return 'final';
  return 'silent';
}

/**
 * The route of a request as a CODE: the matched route's own pattern
 * (/api/cases/:id — written in this repository, never by a caller), or
 * '(unmatched)'. Unlike normalizeRouteKey it never falls back to the path: a
 * path that matched no route can carry a slug or a token.
 */
function routeCode(req) {
  const p = req.route && req.route.path;
  if (typeof p !== 'string' || !p) return '(unmatched)';
  return ((req.baseUrl ? '(mounted)' : '') + p).slice(0, 200);
}

const tenantOfReq = (req) => (req.tenant ? { id: req.tenant.id, slug: req.tenant.slug } : null);

/**
 * The alert(s) for one 5xx — the ONE place both emitters raise from (this
 * file's direct-alert fallback and lib/responseObserver.js's finish handler).
 *
 * WHERE THEY GO (tenancy T2, T8d-3): a 5xx is a fault of the application, so
 * the platform sink (lib/platformDb.js) hears of every one. What it is told
 * depends on whose request it was (lib/platformDb.js about / raise; "the
 * implicit tenant" below is the sink's owner, sinkOwner(), which it is today):
 *   - the implicit tenant's (or, while the registry holds one tenant, a
 *     request that was never entered): ONE row there, with the text — the
 *     stack or body, the path, the user — grouped `route_500:<routeKey>`;
 *   - any other tenant's: a row of codes there — status, method, the route's
 *     pattern, the tenant's id — grouped `route_500:t<id>:<route code>`, and
 *     the row with the text in THAT tenant's own system_alerts, through its
 *     own handle, best effort, grouped `route_500:<routeKey>` like the
 *     implicit tenant's is in its own.
 * The storm budget is per tenant (STORM CAP above).
 *
 * @param {object} seams  platformDb: the sink's resolver; getDb: a tenant's own handle (optional)
 * @param {object} f      status: the context's status; titleStatus: the status in the title;
 *                        message: the text; user: who asked
 */
function raise5xx(seams, req, f) {
  const sink = require('./platformDb');   // lazy require: about / raise (the resolver itself is the seam)
  const who = sink.about(req.tenant);
  const routeKey = normalizeRouteKey(req);
  const suppressed = {
    source: 'app',
    kind: 'route_500_suppressed',
    group_key: `route_500:${routeKey}`,
    severity: 'error',
    title: `500s on ${req.method} ${routeKey} suppressed`,
    message: 'further 500s on this route suppressed this hour (per-instance cap)',
    context: { method: req.method, routeKey, cap: STORM_CAP, tenant: tenantOfReq(req) },
  };
  const full = {
    source: 'app',
    kind: 'route_500',
    group_key: `route_500:${routeKey}`,
    severity: 'error',
    title: `${f.titleStatus} on ${req.method} ${routeKey}`,
    message: f.message,
    context: {
      method: req.method,
      path: String(req.originalUrl || '').slice(0, 500),
      status: f.status,
      user: f.user,
      tenant: tenantOfReq(req),
    },
  };

  if (who.full) {
    const verdict = stormCheck(routeKey);
    if (verdict === 'silent') return;
    alert(seams.platformDb(), verdict === 'final' ? suppressed : full);
    return;
  }

  // Another tenant's request — or nobody's, while more than one tenant exists.
  const id = who.tenantId;
  const code = routeCode(req);
  const whose = id === null ? 'no tenant' : `tenant ${id}`;
  const verdict = stormCheck(`t${id === null ? '-' : id}:${code}`);
  if (verdict === 'silent') return;
  const group_key = `route_500:t${id === null ? '-' : id}:${code}`;
  const coded = verdict === 'final'
    ? {
      source: 'app', kind: 'route_500_suppressed', group_key, severity: 'error',
      title: `500s on ${req.method} ${code} suppressed (${whose})`,
      message: 'further 500s on this route suppressed this hour (per-instance cap)',
      context: { method: req.method, routeKey: code, cap: STORM_CAP, tenant: { id } },
    }
    : {
      source: 'app', kind: 'route_500', group_key, severity: 'error',
      title: `${f.titleStatus} on ${req.method} ${code} (${whose})`,
      message: `status ${f.status}; ${req.method} ${code}; ${whose}. ` +
        (id === null ? 'The request was entered as no tenant: its text is not recorded.' : `The text of the failure is in tenant ${id}'s own alerts, not here.`),
      context: { method: req.method, routeKey: code, status: f.status, tenant: { id } },
    };
  sink.raise(req.tenant, verdict === 'final' ? suppressed : full, coded, seams);
}

// WHERE THE ALERT GOES: raise5xx above. `platformDb` (the sink's resolver —
// this factory holds no pool) and `getDb` (another tenant's own handle) are
// test seams.
function makeErrorMiddleware({ platformDb = require('./platformDb').platformDb, getDb, query } = {}) {
  if (typeof query === 'function') throw new TypeError('errorMiddleware no longer takes a pool: alerts go to lib/platformDb');
  // eslint-disable-next-line no-unused-vars -- 4-arg signature is how Express identifies an error handler
  return function errorMiddleware(err, req, res, next) {
    try {
      const status = err.status || err.statusCode || 500;

      // Body-parser 4xx — answered here so no stack reaches stderr (header).
      // headersSent cannot happen before a body parser runs; if it ever
      // does, the default handler is the one that knows to drop the socket.
      if (status < 500 && CLIENT_BODY_ERROR_TYPES.has(err.type) && !res.headersSent) {
        logClientBodyError(err, req, status);
        return res.status(status).json({ error: err.expose ? err.message : 'bad request' });
      }

      // Every other 4xx (auth middleware errors, etc.) — client noise, not
      // alert-worthy. Delegate to Express's default handler, which is
      // exactly what happened before this middleware existed.
      if (status < 500) return next(err);

      // Capture BEFORE we respond — responding flips headersSent.
      const alreadySent = res.headersSent;

      const stack = (err.stack || '').split('\n').slice(0, 11).join('\n');
      res.locals._errStack = `${err.message || String(err)}\n${stack}`;

      // 5xx: respond if we still can. If headers already went out we don't
      // respond and don't delegate (the default handler would destroy the
      // socket). The observer's finish handler picks up _errStack and emits
      // the single, stack-enriched alert.
      if (!alreadySent) {
        res.status(500).json({ error: 'internal error' });
      }

      // Direct-alert fallback for the two cases the observer can't cover.
      if (alreadySent || !res.locals._observed) {
        raise5xx({ platformDb, getDb }, req, {
          titleStatus: 500,
          status,
          message: res.locals._errStack,
          user: req.auth?.username || req.auth?.userId
            || (req.auth?.type === 'api_key' ? 'api_key' : null),
        });
        // alert() never throws and never rejects — fire-and-forget is safe.
      }
    } catch (e) {
      // The error handler must never itself throw.
      try { console.error('[errorMiddleware] failed:', e.message); } catch (_) {}
      try { if (!res.headersSent) res.status(500).json({ error: 'internal error' }); } catch (_) {}
    }
  };
}

module.exports = makeErrorMiddleware;
module.exports.normalizeRouteKey = normalizeRouteKey;
module.exports.stormCheck = stormCheck;
module.exports.raise5xx = raise5xx;
module.exports.routeCode = routeCode;
module.exports.STORM_CAP = STORM_CAP;