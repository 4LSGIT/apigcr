// lib/auth.superuser.js
//
// Authorization middleware for super-user-only admin tools (DB console,
// API tester, future tools).
// Layers on top of jwtOrApiKey:
//   1. Require valid JWT (API key path rejected — we want named, audited humans).
//   2. Require the `su` role (isSuperuser below).
//   3. Sliding-window rate limit (per tool, per user).
// Every rejection — and every SU action the caller chooses to log — writes
// one row to `admin_audit_log` tagged with the calling tool name.
//
// NOTE on the SU check (access-control A2/A2b, ref/ACCESS_CONTROL_DESIGN.md
// §2.4): SU is the `su` member of users.roles, carried in the JWT roles
// claim. `isSuperuser()` / `rowIsSuperuser()` below are the single source of
// truth for what counts as SU — JWT-shaped and DB-row-shaped respectively.
// users.user_auth is authn status only ('authorized' / 'disabled'); a token
// or row whose user_auth still reads 'authorized - SU' confers nothing.

const jwt = require("jsonwebtoken");
const tokenTenant = require("./tokenTenant");
const jwtOrApiKey = require("./auth.jwtOrApiKey");

function isSuperuser(auth) {
  if (!auth || auth.type !== "jwt") return false;
  // An AI user is never a superuser (lib/userKind.js), whatever roles it carries.
  if (require("./userKind").isAi(auth)) return false;   // lazy require (convention)
  const roles = Array.isArray(auth.roles) ? auth.roles : [];
  return roles.includes("su");
}

/**
 * DB-row variant for callers that check SU from the users table rather than
 * a JWT (freshness rule, design §2.3): pass a row SELECTed with
 * `user_auth`, `roles` AND `user_type` (users.roles is a SET → csv string via mysql2).
 */
function rowIsSuperuser(row) {
  if (!row) return false;
  // The off switch comes first: a disabled user is never SU, whatever roles
  // the row still holds. Pre-A2 this was implicit (disabling overwrote the
  // SU string in user_auth); with SU on the roles SET it must be explicit,
  // or a disabled SU with a live 24h token keeps every DB-read bypass
  // (review finding A2-F1).
  if (!String(row.user_auth || "").startsWith("authorized")) return false;
  // Nor is an AI user (lib/userKind.js), whatever roles the row holds. Known
  // only from a row read WITH user_type: every caller selects it
  // (tests/userKind.inventory.test.js sweeps the callers).
  if (require("./userKind").isAi(row)) return false;   // lazy require (convention)
  const held = String(row.roles || "")
    .split(",").map(s => s.trim()).filter(Boolean);
  return held.includes("su");
}

// ── SU step-up (2026-08-16, rider B) ─────────────────────────────────────────
// A stolen/leaked staff JWT alone must not be enough to run the SU tools: on
// top of the SU check, every superuserOnlyFor() chain requires a short-lived
// ELEVATION TOKEN minted by POST /admin/elevate (routes/admin.elevate.js)
// against the caller's own password. The shell stores it in sessionStorage
// (tab-scoped, dies with the tab — deliberately NOT localStorage) and sends
// it as X-SU-Elevation. Rider B of ref/archive/ORIGIN_SEPARATION_ROLLOUT.md.
//
// Token: JWT { sub: userId, aud: 'su-elev' }, 15m, signed with the existing
// JWT_SECRET. The two token families are mutually rejectable BY AUDIENCE:
//   - an elevation token can never act as a session (jwtOrApiKey rejects any
//     aud !== 'staff'),
//   - a session token can never act as elevation (verify below REQUIRES
//     aud 'su-elev'; staff tokens carry aud 'staff', legacy ones none).
// Elevation ADDS to the SU check, never substitutes: the check runs AFTER
// makeSuperuserCheck, so a non-SU caller with a (self-minted) elevation token
// is still 403'd before elevation is even consulted.
//
// KILL SWITCH: env SU_STEPUP=0 restores exact pre-slice behavior (the
// elevation middleware becomes a pass-through). Default is ON.

const ELEV_AUD    = "su-elev";
const ELEV_TTL_S  = 15 * 60;

function stepupEnabled() {
  return process.env.SU_STEPUP !== "0";
}

function mintElevationToken(userId, tenant, passwordVersion = 0) {
  return jwt.sign(
    tokenTenant.stamp({ sub: String(userId), aud: ELEV_AUD, pwv: Number.isInteger(passwordVersion) ? passwordVersion : 0 }, tokenTenant.ofArgument(tenant)),
    process.env.JWT_SECRET,
    { expiresIn: ELEV_TTL_S }
  );
}

/**
 * true iff `token` is a live elevation token for exactly this user ON THIS
 * TENANT (T6). `tenant` is the caller's own: its request's, or its tool ctx's.
 * No tenant → false: an elevation is never judged tenant-blind.
 */
function verifyElevationToken(token, userId, tenant) {
  return elevationPayload(token, userId, tenant) !== false;
}

/**
 * Which password a live elevation token for exactly this user on this tenant
 * was checked against (its `pwv` — users.password_version at that moment; 0
 * for a token minted before the claim existed) — null wherever
 * verifyElevationToken says false. For the AI-app consent, which takes a
 * step-up only from the CURRENT password (routes/api.mcpOauthConsent.js).
 */
function elevationPasswordVersion(token, userId, tenant) {
  const p = elevationPayload(token, userId, tenant);
  if (p === false) return null;
  return Number.isInteger(p.pwv) ? p.pwv : 0;
}

/**
 * When the elevation token ON THIS REQUEST was issued (its `iat`, whole seconds
 * on this process's clock), if it is a live one for exactly this user on the
 * request's own tenant — null wherever verifyElevationToken says false, and
 * when the request has no registry tenant. For lib/codeRunGate.js: a sealed
 * code run honours a step-up only when it was confirmed after the run was
 * opened.
 */
function requestElevationIssuedAt(req, userId) {
  const tenant = tokenTenant.forVerify(req);
  if (!tenant) return null;
  const token = req.headers["x-su-elevation"];
  const p = elevationPayload(token, userId, tenant);
  return p !== false && Number.isInteger(p.iat) ? p.iat : null;
}

/** The one verify behind all three: the token's payload, or false. */
function elevationPayload(token, userId, tenant) {
  if (!token || typeof token !== "string") return false;
  const t = tokenTenant.forVerify({ tenant, via: "elevation" });
  if (!t) return false;
  try {
    const p = jwt.verify(token, process.env.JWT_SECRET, { audience: ELEV_AUD });
    if (!tokenTenant.check(p, t)) return false;
    return String(p.sub) === String(userId) ? p : false;
  } catch (_) {
    return false;
  }
}

function makeElevationCheck(tool) {
  elevationCheck.authMeta = Object.freeze({ kind: 'elevation', tool }); // Casey v2 S0 — lib/routeCatalog.js
  return elevationCheck;
  function elevationCheck(req, res, next) {
    if (!stepupEnabled()) return next();
    if (verifyElevationToken(req.headers["x-su-elevation"], req.auth.userId, req.tenant)) {
      return next();
    }
    auditAdminAction(req.db, {
      tool,
      userId:   req.auth?.userId   ?? null,
      username: req.auth?.username ?? null,
      route:    req.originalUrl,
      method:   req.method,
      status:   "rejected_no_elevation",
      ip:        req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress,
      userAgent: req.headers["user-agent"] || "unknown",
    }).catch(err => console.error("[superuser] audit log failed:", err.message));
    // Distinct code so the shell's apiSend can react (password modal + retry)
    // instead of treating it as an expired session. Runs BEFORE the rate-limit
    // middleware so the elevate round-trip never burns the tool's budget.
    return res.status(401).json({
      error: "Elevation required — confirm your password to use superuser tools.",
      code: "elevation_required",
    });
  };
}

// ── rate limiter (per-tool + per-user, sliding window, in-memory) ────────────
// This is a runaway-loop guardrail, not a security control. It is in-memory,
// so on Cloud Run with N instances the effective ceiling is (limit × N).
//
// Buckets are keyed `${tool}:${userId}`. Before 2026-08 they were keyed by
// userId alone and shared across every SU tool, which meant a DB Console
// batch would lock the same human out of the users admin, API keys, and
// credentials for the rest of the minute. Tools now get independent budgets.
//
// Limit resolution order (first match wins):
//   1. env  SU_RATE_LIMIT_<TOOL>   e.g. SU_RATE_LIMIT_DB_CONSOLE=200
//   2. RATE_BY_TOOL below
//   3. env  SU_RATE_LIMIT_DEFAULT
//   4. RATE_DEFAULT
const RATE_WINDOW_MS = 60_000;
const RATE_DEFAULT   = 30;

// Per-tool ceilings. db_console is high because a human doing schema work
// legitimately fires bursts (schema load + saved queries + several runs);
// large multi-statement runs go through POST /admin/db/batch, which costs a
// single token no matter how many statements it carries.
const RATE_BY_TOOL = {
  db_console: 120,
  api_tester: 60,
  // Browsing scratch is bursty the same way the DB console is: one list, then
  // a GET per key as you click down an audit. 30 runs out mid-review.
  scratch: 60,
  // Step-up: /admin/elevate bcrypt-verifies the caller's password. Keep the
  // ceiling LOW — with a stolen JWT this endpoint is an online oracle for the
  // SU's password, and 30/min (the default) is a dictionary attack's friend.
  // Failures are audited (rejected_bad_password), so a probing run is visible.
  elevate: 10,
};

const hits = new Map(); // `${tool}:t${tenant id}:${userId}` -> number[] of timestamps (T4: user ids collide across tenants)

function envLimitFor(tool) {
  const key = "SU_RATE_LIMIT_" + String(tool).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

const limitCache = new Map();
function rateLimitFor(tool) {
  if (limitCache.has(tool)) return limitCache.get(tool);
  const envDefault = Number(process.env.SU_RATE_LIMIT_DEFAULT);
  const limit =
    envLimitFor(tool) ??
    RATE_BY_TOOL[tool] ??
    (Number.isFinite(envDefault) && envDefault > 0 ? Math.floor(envDefault) : RATE_DEFAULT);
  limitCache.set(tool, limit);
  return limit;
}

// Drop buckets whose newest hit is older than the window. Cheap, and only
// runs once the map has grown past a threshold, so the hot path stays O(1).
function sweep(now) {
  if (hits.size < 200) return;
  const cutoff = now - RATE_WINDOW_MS;
  for (const [k, arr] of hits) {
    if (!arr.length || arr[arr.length - 1] < cutoff) hits.delete(k);
  }
}

function rateLimitCheck(tool, userId) {
  const limit  = rateLimitFor(tool);
  const now    = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  const key    = `${tool}:${userId}`;
  const arr    = (hits.get(key) || []).filter(t => t >= cutoff);
  if (arr.length >= limit) {
    hits.set(key, arr);
    return { ok: false, limit, retryInMs: arr[0] + RATE_WINDOW_MS - now };
  }
  arr.push(now);
  hits.set(key, arr);
  sweep(now);
  return { ok: true, limit };
}

// Test hook — lets suites reset state between cases without reloading the module.
function _resetRateLimits() {
  hits.clear();
  limitCache.clear();
}

// ── awaited audit log (generic) ──────────────────────────────────────────────
// Writes one row to admin_audit_log. `row.tool` is required. `row.details`
// is the tool-specific JSON bucket.
async function auditAdminAction(db, row) {
  if (!row?.tool) throw new Error("auditAdminAction: row.tool is required");
  const sql = `
    INSERT INTO admin_audit_log
      (tool, user_id, username, route, method, status, error_message,
       duration_ms, ip_address, user_agent, details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const params = [
    row.tool,
    row.userId ?? null,
    row.username ?? null,
    row.route,
    row.method,
    row.status,
    row.errorMessage ?? null,
    row.durationMs ?? null,
    row.ip ?? null,
    row.userAgent ?? null,
    row.details ? JSON.stringify(row.details) : null,
  ];
  return db.query(sql, params);
}

// ── DB-console wrapper (back-compat shape for existing callsites) ────────────
// Keeps top-level queryText/readOnlyMode/rowCount in the caller's shape, packs
// them into `details` for storage. No admin.dbConsole.js callsites need to
// change.
async function auditDbConsole(db, row) {
  return auditAdminAction(db, {
    tool: "db_console",
    userId: row.userId,
    username: row.username,
    route: row.route,
    method: row.method,
    status: row.status,
    errorMessage: row.errorMessage,
    durationMs: row.durationMs,
    ip: row.ip,
    userAgent: row.userAgent,
    details: {
      query_text:     row.queryText ?? null,
      read_only_mode: !!row.readOnlyMode,
      row_count:      row.rowCount ?? null,
    },
  });
}

// ── middleware factories ─────────────────────────────────────────────────────
// superuserOnlyFor(tool) returns a middleware chain that tags rejection-audit
// rows with the given tool name. Before the factory, all rejections landed
// under "db_console" regardless of caller.

function makeSuperuserCheck(tool) {
  superuserCheck.authMeta = Object.freeze({ kind: 'su', tool }); // Casey v2 S0 — lib/routeCatalog.js
  return superuserCheck;
  function superuserCheck(req, res, next) {
    if (!isSuperuser(req.auth)) {
      auditAdminAction(req.db, {
        tool,
        userId:   req.auth?.userId   ?? null,
        username: req.auth?.username ?? null,
        route:    req.originalUrl,
        method:   req.method,
        status:   "rejected_not_su",
        ip:        req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"] || "unknown",
      }).catch(err => console.error("[superuser] audit log failed:", err.message));
      return res.status(403).json({ error: "Superuser access required" });
    }
    next();
  };
}

function makeRateLimitMiddleware(tool) {
  rateLimitMiddleware.authMeta = Object.freeze({ kind: 'rateLimit', tool }); // Casey v2 S0 — lib/routeCatalog.js
  return rateLimitMiddleware;
  function rateLimitMiddleware(req, res, next) {
    const { ok, limit, retryInMs } = rateLimitCheck(tool, require("./rateLimiter").tenantKey(req, req.auth.userId));
    if (!ok) {
      const retrySec = Math.max(1, Math.ceil(retryInMs / 1000));
      auditAdminAction(req.db, {
        tool,
        userId:   req.auth.userId,
        username: req.auth.username,
        route:    req.originalUrl,
        method:   req.method,
        status:   "rejected_rate_limit",
        ip:        req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"] || "unknown",
        details:  { limit, window_sec: RATE_WINDOW_MS / 1000, retry_in_ms: retryInMs },
      }).catch(err => console.error("[superuser] audit log failed:", err.message));
      res.set("Retry-After", retrySec);
      return res.status(429).json({
        error: `Rate limit exceeded — ${limit}/min for ${tool}. Retry in ${retrySec}s.`,
        tool,
        limit,
        windowSec: RATE_WINDOW_MS / 1000,
        retryInMs,
      });
    }
    next();
  };
}

function superuserOnlyFor(tool) {
  if (!tool || typeof tool !== "string") {
    throw new Error("superuserOnlyFor: tool name required");
  }
  // Order is load-bearing: SU check first (non-SU stays a plain 403, never an
  // elevation prompt), elevation before rate-limit (an elevate round-trip
  // must not spend the tool's budget).
  return [jwtOrApiKey, makeSuperuserCheck(tool), makeElevationCheck(tool), makeRateLimitMiddleware(tool)];
}

// The elevate endpoint's own guard chain — everything superuserOnlyFor does
// EXCEPT the elevation check (which it exists to satisfy; requiring it here
// would be circular). Not for any other route.
function superuserPreElevationFor(tool) {
  if (!tool || typeof tool !== "string") {
    throw new Error("superuserPreElevationFor: tool name required");
  }
  return [jwtOrApiKey, makeSuperuserCheck(tool), makeRateLimitMiddleware(tool)];
}

// Back-compat: existing callers that destructure `superuserOnly` keep working,
// and their rejection-audit rows land with tool='db_console'.
const superuserOnly = superuserOnlyFor("db_console");

module.exports = {
  // Legacy exports (unchanged call shape)
  superuserOnly,
  auditDbConsole,
  isSuperuser,
  rowIsSuperuser,
  // New generalized exports
  superuserOnlyFor,
  auditAdminAction,
  // SU step-up (2026-08-16)
  superuserPreElevationFor,
  mintElevationToken,
  verifyElevationToken,
  elevationPasswordVersion,
  requestElevationIssuedAt,
  stepupEnabled,
  // Rate-limit introspection / test hooks
  rateLimitFor,
  _resetRateLimits,
};