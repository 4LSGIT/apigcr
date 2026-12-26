// lib/codeRunGate.js
//
// The server's side of a SEALED code run (snippet box S1).
//
// A sealed run (public/js/ycSealedBox.js) has no network of its own: every
// request it makes is sent for it by the shell's apiSend, with the header
// `X-YC-Code-Run: <run id>` (lib/codeRunRules.js HEADER). A request without
// the header is not touched anywhere: one property read, then on.
//
// A request WITH the header is judged in two places, and goes on to its
// handler only when both let it.
//
// middleware() — mounted once in server.js, after the request's database is
// attached and BEFORE the route loop, so no route is reached around it:
//   1. the header is one string of digits (a repeated header, a sign, a
//      decimal point, a JSON-ish value: refused — the id is text before it is
//      a SQL parameter);
//   2. the request carries no machine key (x-api-key, x-readonly-api-key): a
//      tagged request is a signed-in person's, so the staff gate behind this
//      can only take its token branch;
//   3. the path is in one spelling and no rule of lib/codeRunRules.js names it;
//   4. the route Express will dispatch it to (lib/routeCatalog.js findRoute,
//      read from the live stack) is a STAFF route: staff, staff:can or su.
//      A public, key or portal route, a route the catalog cannot classify, and
//      a path with no route at all are refused HERE: a tagged request never
//      reaches a handler that no staff gate stands in front of.
//   It then leaves req._codeRunTag for the staff gate.
//
// judge() — called by BOTH staff gates (lib/auth.jwtOrApiKey.js and
// lib/auth.requireAuth.js) on their token branch, with the payload they have
// just verified, before they let the request on. No token is verified in this
// file: the gate's own verdict is the identity.
//   5. the middleware vouched for this request (no req._codeRunTag = refused:
//      a gate that sees the header on an app without the middleware fails
//      closed);
//   6. the token is a plain staff session — not View-as, not an AI
//      connection's;
//   7. the run id is a code_box row of THIS user, opened sealed, not finished,
//      and opened within RUN_LIFETIME_MIN minutes;
//   8. a superuser step-up token on the request is kept only when it was
//      issued after that run was opened (dropStaleElevation): otherwise the
//      request goes on without it and is answered as any call without a
//      step-up is, so the shell asks its user once per run.
// Step 4 is what makes 5–8 unskippable: it also requires the matched route's
// chain to hold a gate that says it calls judge() (`judgesCodeRun`, or a name
// in DYNAMIC_GATES) and refuses the request when none does, and step 2 leaves
// that gate only its token branch. The route's gate then decides what the user may do, as always; this
// file decides only what the run may not.
//
// WHAT IS RECORDED. Nothing new is written for a call that goes on: the staff
// gate's own jwt_api_audit_log row already keeps the request headers, minus
// credentials, and this header is not one. So "what did run N call" is
//   SELECT id, created_at, method, route, auth_status FROM jwt_api_audit_log
//    WHERE JSON_UNQUOTE(JSON_EXTRACT(headers, '$."x-yc-code-run"')) = 'N'
// A refusal made here writes its row through the same logger, with
// auth_status 'code_run_refused'. The table has no column for the HTTP status
// a route answered; auth_status is the gates' verdict.
//
// A refusal is a 403 with a fixed message, code 'code_run_refused' and the
// `rule` that refused. A token that does not verify is answered by the staff
// gate itself, as for any request, so the shell's re-login works unchanged for
// a tagged call; the superuser password prompt appears once per run (step 8).
// A database fault while
// reading the run row is a 500: the call does not go on.

'use strict';

const rules = require('./codeRunRules');
const { isViewAsPayload } = require('./auth.impersonation');
const { isGrantPayload } = require('./mcpGrantRule');

const TOOL = 'code_box';              // routes/api.codeBox.js TOOL
const RUN_LIFETIME_MIN = 30;
const ID_RE = /^[1-9]\d{0,15}$/;
const STAFF_CLASSES = new Set(['staff', 'staff:can', 'su']);
const KEY_HEADERS = Object.freeze(['x-api-key', 'x-readonly-api-key']);
const ELEVATION_HEADER = 'x-su-elevation';

// A gate that calls judge() says so on itself: the property `judgesCodeRun`, set to true
// (lib/auth.jwtOrApiKey.js, and every gate lib/auth.requireAuth.js makes).
// These route-local gates carry no mark of their own and are known by NAME:
// each only hands the request to a marked gate it picks per request.
// tests/codeRunGate.test.js pins the file that may define each name and
// drives every route behind them.
const DYNAMIC_GATES = Object.freeze({
  perKeyGate: 'routes/api.appSettings.js: picks one of its lib/auth.requireAuth gates by the setting key',
  gateByScope: 'routes/api.uiConfig.js: picks one of its two lib/auth.requireAuth gates by the body scope',
});
function gateJudges(fn) {
  return typeof fn === 'function'
    && (fn.judgesCodeRun === true || Object.prototype.hasOwnProperty.call(DYNAMIC_GATES, fn.name || ''));
}
/**
 * Does every route registered at this catalog row hold a gate that judges the run?
 * Read from the live stack on each tagged request, kept nowhere: a run makes a few
 * hundred calls at most.
 */
function chainJudges(app, row, catalog) {
  let found = 0;
  for (const l of catalog.listRouteLayers(app)) {
    if (l.method !== row.method || l.path !== row.path) continue;
    if (!l.middlewares.some(gateJudges)) return false;
    found++;
  }
  return found > 0;
}

const NOT_A_RUN = 'This request names a code run that is not a live sealed run of yours.';

// The run row a tagged call must name. `mode` is written only by a sealed open
// (routes/api.codeBox.js); a View-as run carries target_user_id and is never sealed.
const RUN_SQL = `
  SELECT id, UNIX_TIMESTAMP(created_at) AS opened_at FROM admin_audit_log
   WHERE id = ? AND tool = ? AND status = 'run' AND user_id = ?
     AND JSON_EXTRACT(details, '$.mode') = CAST('"sealed"' AS JSON)
     AND JSON_EXTRACT(details, '$.target_user_id') IS NULL
     AND created_at > NOW() - INTERVAL ${RUN_LIFETIME_MIN} MINUTE
   LIMIT 1`;

/** Is `userId`'s run `runId` a live sealed run? -> boolean. Throws on a database fault. */
async function isLiveSealedRun(db, runId, userId) {
  return (await liveSealedRun(db, runId, userId)) !== null;
}

/** The same question, answered with the row: { id, openedAt (database clock, whole seconds) } or null. */
async function liveSealedRun(db, runId, userId) {
  // Numbers, or nothing: the engine reads text beside a numeric column as a number.
  if (!Number.isSafeInteger(runId) || runId < 1 || !Number.isSafeInteger(userId) || userId < 1) return null;
  const [rows] = await db.query(RUN_SQL, [runId, TOOL, userId]);
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const openedAt = Number(rows[0].opened_at);
  return { id: runId, openedAt: rows[0].opened_at != null && Number.isFinite(openedAt) ? openedAt : null };
}

/**
 * The superuser step-up of a tagged call. A password confirmed BEFORE the run
 * was opened says nothing about this run, so its elevation token is taken off
 * the request: every reader of the header then answers as it does when none is
 * held, and the shell asks its user. Honoured only when the token was issued
 * in a LATER second than the one the run row was written in (the token's clock
 * is this process's, the row's is the database's; an equal second proves no
 * order, and anything unreadable counts as old).
 */
function dropStaleElevation(req, userId, openedAt) {
  if (!Object.prototype.hasOwnProperty.call(req.headers, ELEVATION_HEADER)) return;
  let fresh = false;
  try {
    const { requestElevationIssuedAt } = require('./auth.superuser');   // lazy require (load order)
    const iat = requestElevationIssuedAt(req, userId);
    fresh = Number.isInteger(iat) && Number.isFinite(openedAt) && iat > Math.ceil(openedAt);
  } catch (_) { fresh = false; }
  if (!fresh) delete req.headers[ELEVATION_HEADER];
}

function tagged(req) {
  return !!req && !!req.headers && Object.prototype.hasOwnProperty.call(req.headers, rules.HEADER);
}

// lazy require (load order): the logger's module requires this one.
function logRefusal(req, logAttempt, username) {
  try {
    const log = typeof logAttempt === 'function' ? logAttempt : require('./auth.jwtOrApiKey').logJwtApiAttempt;
    log(req, username ? 'jwt' : 'none', username || null, 'code_run_refused');
  } catch (_) { /* the refusal still stands */ }
}
function refuse(req, res, rule, message, logAttempt, username) {
  logRefusal(req, logAttempt, username);
  res.status(403).json({ error: message, code: 'code_run_refused', rule });
  return false;
}

function middleware() {
  return function codeRunGate(req, res, next) {
    if (!tagged(req)) return next();
    delete req._codeRunTag;

    // 1. the tag itself
    const raw = req.headers[rules.HEADER];
    if (typeof raw !== 'string' || !ID_RE.test(raw)) return void refuse(req, res, 'tag', NOT_A_RUN);
    const runId = Number(raw);
    if (!Number.isSafeInteger(runId)) return void refuse(req, res, 'tag', NOT_A_RUN);

    // 2. no machine key beside it
    for (const h of KEY_HEADERS) {
      if (Object.prototype.hasOwnProperty.call(req.headers, h)) return void refuse(req, res, 'key', rules.FIXED);
    }

    // 3. the path Express is dispatching on (not originalUrl: a middleware may have re-pointed req.url)
    const dispatched = typeof req.path === 'string' ? `${req.baseUrl || ''}${req.path}` : null;
    const verdict = rules.judge(req.method, dispatched);
    if (!verdict.ok) return void refuse(req, res, verdict.rule, verdict.message);

    // 4. a staff route, or nothing
    let row = null;
    try {
      const catalog = require('./routeCatalog');   // lazy require (load order: it loads every auth module)
      row = catalog.findRoute(catalog.catalogFor(req.app), String(req.method).toUpperCase(), dispatched);
    } catch (err) {
      console.error('[codeRunGate] route catalog failed:', err && err.message);
      row = null;
    }
    if (!row || !STAFF_CLASSES.has(row.authClass)) return void refuse(req, res, 'route-class', rules.FIXED);
    // ...whose chain holds a gate that calls judge(): a staff route behind some other
    // gate would answer a tagged call unjudged, so it is refused here instead.
    let judged = false;
    try { judged = chainJudges(req.app, row, require('./routeCatalog')); } catch (err) {
      console.error('[codeRunGate] route chain could not be read:', err && err.message);
    }
    if (!judged) return void refuse(req, res, 'route-class', rules.FIXED);

    req._codeRunTag = Object.freeze({ id: runId });
    // Not a gate (it runs after the answer): says so loudly if a tagged call was ever
    // answered without judge() having passed it.
    res.on('finish', () => {
      if (res.statusCode < 400 && !req.codeRun) {
        console.error(`[codeRunGate] run ${runId}: ${req.method} ${dispatched} was answered ${res.statusCode} without the staff gate's verdict`);
      }
    });
    return next();
  };
}

/**
 * judge(req, res, payload, logAttempt) -> Promise<boolean>
 * For the staff gates, with the token payload they verified. true: go on (req.codeRun is set).
 * false: the answer is already sent. Never rejects.
 */
async function judge(req, res, payload, logAttempt) {
  const username = payload && typeof payload.username === 'string' ? payload.username : null;
  try {
    const tag = req._codeRunTag;
    // 5. the middleware vouched for this request, with this very header
    if (!tag || typeof tag !== 'object' || String(tag.id) !== req.headers[rules.HEADER]) {
      return refuse(req, res, 'tag', NOT_A_RUN, logAttempt, username);
    }
    // 6. a plain staff session
    if (isViewAsPayload(payload) || payload.act !== undefined) return refuse(req, res, 'view-as', rules.FIXED, logAttempt, username);
    if (isGrantPayload(payload)) return refuse(req, res, 'ai-connector', rules.FIXED, logAttempt, username);
    const userId = Number(payload.sub);
    if ((typeof payload.sub !== 'number' && typeof payload.sub !== 'string') || !Number.isSafeInteger(userId) || userId < 1) {
      return refuse(req, res, 'run', NOT_A_RUN, logAttempt, username);
    }
    // 7. the run
    let live;
    try {
      live = await liveSealedRun(req.db, tag.id, userId);
    } catch (err) {
      console.error('[codeRunGate] run lookup failed:', err && err.message);
      res.status(500).json({ error: 'The code run could not be checked.' });
      return false;
    }
    if (!live) return refuse(req, res, 'run', NOT_A_RUN, logAttempt, username);
    // 8. a step-up confirmed before this run was opened is not this run's
    dropStaleElevation(req, userId, live.openedAt);
    req.codeRun = Object.freeze({ id: tag.id, userId, openedAt: live.openedAt });
    return true;
  } catch (err) {
    console.error('[codeRunGate] judge failed:', err && err.message);
    try { if (!res.headersSent) res.status(500).json({ error: 'The code run could not be checked.' }); } catch (_) { /* gone */ }
    return false;
  }
}

module.exports = { middleware, judge, isLiveSealedRun, liveSealedRun, gateJudges, _chainJudges: chainJudges, DYNAMIC_GATES, tagged, RUN_LIFETIME_MIN, RUN_SQL, NOT_A_RUN, STAFF_CLASSES, KEY_HEADERS };
