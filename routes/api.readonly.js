// routes/api.readonly.js
//
// POST /api/readonly/sql  — execute a single read-only SQL statement.
//
// Auth:    X-Readonly-Api-Key header → readonlyApiKeyAuth + requireKeyScope('sql.ro')
// Body:    { sql: string, params?: array, maxRows?: number, timeoutMs?: number }
// Returns: { ok, rows, fields, rowCount, truncated, durationMs }
//
// GET /api/readonly/settings — app_settings without its secrets (below).
// Same auth and scope; one readonly_query_log row per call.
//
// GET /api/readonly/whoami — the calling key's own scopes and expiry (below).
// Key auth, deliberately no scope; one readonly_query_log row per call.
//
// GET | POST /api/readonly/front-door — what the origin saw of THIS request:
// the front-door mode, whether the request proved itself, the host and client
// IP the app derives, the tenant the request was entered as, the socket
// address, the forwarding headers as they arrived, and (POST, sent as `Content-Type: application/vnd.yisracase.proof`)
// the byte count and SHA-256 of the body (below). Header
// values and the values derived from them are cut at 300 characters, the path
// at 2000.
// Key auth + the sql.ro scope; one readonly_query_log row per AUTHENTICATED
// call (a 401 / 403 writes admin_audit_log instead, as on every key route).
//
// POST /api/readonly/no-ambient-probe — the positive control of the
// `[tenant] no ambient` tally (below). Key auth + the sql.ro scope; once a
// minute per root key; one readonly_query_log row per authenticated call.
//
// Safety layers (in order):
//   1. DB user `yc_ro` has only SELECT — hard guarantee, can't
//      DDL/DML regardless of any bug above. Which tables it is granted is
//      lib/roGrants.js's; layer 7 stands whatever the grants are.
//   2. multipleStatements: false on the RO pool — no batching.
//   2a. The statement is checked as it will run: the values are written in
//      first (lib/sqlGuard finalText) and that text is what is sent.
//   3. App-level isReadOnlyQuery() — friendlier error than waiting for
//      a permission failure.
//   4. INTO OUTFILE / DUMPFILE explicitly rejected (also blocked by
//      no-FILE-priv, but again, friendlier error).
//   5. Per-session MAX_EXECUTION_TIME — kills runaway SELECTs.
//   6. Row cap in the response payload — prevents accidental dump of
//      huge result sets to the caller.
//   7. Table tiers (lib/sqlGuard, access SEC-3): SECRET_TABLES refuse every
//      key; SENSITIVE_TABLES refuse a key without `sql.ro.sensitive` (403
//      naming the scope). Every readonly_query_log row records whether the
//      key held that scope (`sensitive_key`).

const crypto  = require("crypto");
const express = require("express");
const router  = express.Router();
const tenantDb = require("../lib/tenantDb");   // the read-only pool is asked for per request, by tenant
const tenant = require("../lib/tenant");
const { readonlyApiKeyAuth, requireKeyScope } = require("../lib/auth.readonly");
const { KEY_SCOPES, keyAllows } = require("../lib/capabilities");
const frontDoor = require("../lib/frontDoor");
const appBuild = require("../lib/appBuild");
const { makeLimiter, tenantKey } = require("../lib/rateLimiter");
const queryLog = require("../services/devTools/queryLog");
const readonlySql = require("../services/devTools/readonlySql");
const settingsRead = require("../services/devTools/settings");

const { SENSITIVE_SCOPE } = readonlySql;
// Explicit scope: a legacy NULL-scopes key does not hold it (lib/capabilities).
const holdsSensitive = (req) => keyAllows(req.auth, SENSITIVE_SCOPE);

const ipOf = (req) =>
  req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress;

// Who is calling and from where, as the shared functions and the log take it
// (services/devTools/): the key auth just loaded, the request's address and
// user-agent text.
const callerOf = (req) => ({ apiKeyId: req.auth.keyId });
const clientOf = (req) => ({ ip: ipOf(req), userAgent: req.headers["user-agent"] });

// Fire-and-forget log to readonly_query_log. Uses the main pool
// (req.db) — the RO pool physically can't INSERT. The INSERT itself is
// services/devTools/queryLog.js (the table's one writer): this names who is
// calling — the session key — and whether it holds the sensitive scope, which
// is decided HERE, by keyAllows, and handed over as a boolean.
function logQuery(req, fields) {
  queryLog.note(
    "[api.readonly] query-log insert failed:",
    req.db,
    { apiKeyId: req.auth?.keyId ?? null },
    { ip: ipOf(req), userAgent: req.headers["user-agent"], sensitive: holdsSensitive(req) },
    fields,
  );
}

// The body is services/devTools/readonlySql.js (MCP OAuth P1c-2b): this route
// is its key auth, its scope, and the three things only the edge knows — who
// is calling (the session key), whether it holds the sensitive scope
// (keyAllows, here), and WHOSE read-only pool it runs on (the request's
// tenant's, asked for only once a statement has passed every check).
router.post("/api/readonly/sql", readonlyApiKeyAuth, requireKeyScope("sql.ro"), async (req, res) => {
  const started = Date.now();
  const { sql, params, maxRows, timeoutMs } = req.body || {};
  const out = await readonlySql.run({
    db: req.db, roDb: () => tenantDb.getRoDb(req.tenant),
    caller: callerOf(req), sensitive: holdsSensitive(req), client: clientOf(req),
    sql, params, maxRows, timeoutMs,
  });
  // An answer res.json cannot write (a value JSON refuses, a string past the
  // engine's limit) is this route's failure, as it was when the body lived
  // here: the row the body wrote stands, an error row follows it, and the
  // caller is answered — never left waiting on a rejection nobody handles.
  try {
    res.status(out.status).json(out.body);
  } catch (err) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      duration_ms: Date.now() - started,
      status: "error", error_text: err.message,
    });
    res.status(400).json({ error: readonlySql.callerText(err), code: err.code || null });
  }
});

/**
 * The same two pools for a CONNECTION's call (routes/mcp.js grantSql /
 * grantSettings — no tool reaches them yet): the read-write handle and the
 * read-only pool of the tenant the request was entered as, never another's.
 * Here because this file is where the read-only pool is asked for
 * (tests/tenantProvisioning.rules.test.js pins every caller of getRoDb).
 */
const poolsOf = (req) => ({ db: tenantDb.getDb(req.tenant), roDb: () => tenantDb.getRoDb(req.tenant) });

// ─── GET /api/readonly/settings ──────────────────────────────────────
// app_settings without its secrets, judged by the settings registry in code.
// The body, the one statement that reads the table on the read-only pool
// (SETTINGS_SQL) and the rule of what is served (aiReadableSetting) are
// services/devTools/settings.js (MCP OAuth P1c-2b).
// → { ok, settings: [{ key, value, updated_at, registered, kind, home }],
//     count, durationMs }  ordered by key.
router.get("/api/readonly/settings", readonlyApiKeyAuth, requireKeyScope("sql.ro"), async (req, res) => {
  const started = Date.now();
  const out = await settingsRead.read({
    db: req.db, roDb: () => tenantDb.getRoDb(req.tenant),
    caller: callerOf(req), sensitive: holdsSensitive(req), client: clientOf(req),
  });
  try {   // an answer that cannot be written: as the SQL route above
    res.status(out.status).json(out.body);
  } catch (err) {
    logQuery(req, {
      sql_text: "GET /api/readonly/settings",
      duration_ms: Date.now() - started,
      status: "error", error_text: err.message,
    });
    res.status(500).json({ error: "settings read failed" });
  }
});

// What the calling key can do, read from the row auth just loaded. This is the
// authority the key string's suffix can't be: scopes are editable after mint, a
// child narrows with its parent, and a legacy key stores none — so `scopes` is
// computed by the same keyAllows every gate uses, never echoed from the column,
// and `expiresAt` is when the key stops working (a child dies with its parent).
// Unscoped on purpose: it discloses nothing a scope 403 or an expiry 401 does
// not already tell the holder (tests/keyScopes.test.js pins this one exception).
router.get("/api/readonly/whoami", readonlyApiKeyAuth, (req, res) => {
  const { keyId, label, scopes, expiresAt, parentExpiresAt, parentKeyId } = req.auth;
  logQuery(req, { sql_text: "GET /api/readonly/whoami", row_count: 1, status: "success" });
  res.json({
    ok: true,
    id: keyId,
    label,
    scopes: Object.keys(KEY_SCOPES).filter((s) => keyAllows(req.auth, s)),
    legacy: scopes == null,
    expiresAt: (parentExpiresAt && parentExpiresAt < expiresAt ? parentExpiresAt : expiresAt).toISOString(),
    parentKeyId,
  });
});

// ─── GET | POST /api/readonly/front-door ─────────────────────────────
// What the origin saw of THIS request (hosts-routes S4b2a). The front door's
// live proofs (cloudflare/front-door/, ref/FRONT_DOOR_RUNBOOK.md) need the
// origin to say what reached it: the mode, whether the secret was accepted,
// the host and client IP every route derives through lib/frontDoor, the
// socket address Cloud Run presents (what `enforce`'s loopback exemption
// rests on), and for a POST the size and SHA-256 of the body as it arrived.
//
// WHY THIS IS SAFE TO SERVE TO A sql.ro KEY, IN EVERY MODE. It echoes the
// caller's OWN request back: every `seen` value is a header or request line
// the caller (or the proxies it came through) sent, and host / client_ip /
// req_ip are derived from those alone. The infrastructure facts it adds are
// the tenant's id and slug (the tenant whose database holds the caller's own
// key — no other tenant's key authenticates here),
// the build commit (public at GET /api/version), the mode (observable from
// outside: in `enforce` a direct request is a 403), the host's kind (the
// public surface answers differently per host already) and the socket's peer
// address — the proxy hop in front of this container, not another caller.
// Never echoed: the key header, authorization, cookies, the front-door secret
// (only `secret_header_present`, which must read false — the middleware
// deleted the header before any route ran; this is the live proof of that).
// Gated on sql.ro like the two routes above: whoami stays the one unscoped
// mount (tests/keyScopes.test.js).
//
// THE BODY (POST) is counted and hashed as it streams — never buffered whole,
// never stored. The contract is `Content-Type: application/vnd.yisracase.proof`
// (ECHO_PROOF_TYPE): a type no parser in the app claims. The parsers that can
// run ahead of this route, i.e. every one mounted without a path (inventory
// 2026-12-08; tests/frontDoorEcho.test.js fails when one is added):
//   server.js              express.json        application/json
//   server.js              express.urlencoded  application/x-www-form-urlencoded
//   routes/badge-ask-route.js  express.raw     audio/*, application/octet-stream (12 MB)
//   routes/badge-ask-route.js  express.json    application/json (a no-op second)
// The last two are a pathless router.use, so they see every request that
// reaches a route file loaded after theirs — and server.js loads routes/ in
// fs.readdirSync order, which is the filesystem's, not the alphabet's. So
// whether `application/octet-stream` reaches this handler unread depends on
// the directory order of the deployed image: do not send it as the proof.
// (Scoped parsers — /hooks, /webhooks, the per-route multer / busboy /
// express.text mounts — never see this path.)
// What a body some parser did take is answered as:
//   a Buffer in req.body (express.raw)  { bytes, sha256, note: "buffered upstream" }
//                                       — the bytes are all there, so they are
//                                       still hashed; it was not streamed
//   anything else (JSON, urlencoded)    { bytes: null, sha256: null, note:
//                                       "parsed upstream" } — never a wait on a
//                                       drained stream
// Unclaimed types (the proof type, multipart, text/plain, none, and
// octet-stream when nothing took it) are streamed. More than 64 MB → 413;
// 30 s without a chunk → 408.
//
// AN UNREAD BODY. Auth and the scope gate run before anything reads the body, so a refused POST
// leaves it on the wire; node would then read and discard ALL of it to keep
// the connection alive (IncomingMessage._dump). Here every answer that leaves
// a body unfinished — the auth 401, the scope 403, the 413, the 408 — is followed by a short
// lingering close: the rest is discarded for at most `lingerMs` (so the client
// can read the answer; an immediate close resets the connection under it),
// then the socket is destroyed. A request that finishes inside that window
// keeps its connection.
const ECHO_LIMITS = {
  maxBodyBytes: 64 * 1024 * 1024,
  idleMs: 30_000,      // no chunk for this long → 408
  lingerMs: 1_000,     // after an answer, how long an unfinished body is still discarded
};
const ECHO_PROOF_TYPE = "application/vnd.yisracase.proof";
const ECHO_HEADER_CHARS = 300;
const ECHO_PATH_CHARS = 2000;
const ECHO_XFF_MAX = 20;

const cutTo = (v, n) => (typeof v === "string" ? v.slice(0, n) : null);
const cutHeader = (v) => cutTo(v, ECHO_HEADER_CHARS);

// Mounted on the path, ahead of the routes, so it also covers the answers
// readonlyApiKeyAuth and the scope gate give (the route's first handler stays
// the auth itself). `no-transform`: server.js's compression() honours it and
// leaves the answer as written — the proof is never re-encoded on the way out.
function frontDoorEchoGuard(req, res, next) {
  res.set("Cache-Control", "no-store, no-transform");
  res.once("finish", () => {
    if (req.complete) return;
    const socket = req.socket;
    req.resume();                                  // discard, never buffer
    setTimeout(() => {
      if (!req.complete && socket && !socket.destroyed) socket.destroy();
    }, ECHO_LIMITS.lingerMs).unref();
  });
  next();
}

// → { bytes, sha256 } | { error: 'too_large' | 'idle' | 'aborted' }. Never
// rejects, and leaves no listener or timer behind on any outcome.
function hashRequestBody(req) {
  // A client that left while the key lookup was awaited has ALREADY emitted
  // aborted / close: no listener attached now would hear it, and only the idle
  // timer would end the wait — a 408 written to nobody. A request that is
  // merely complete (its body all here, unread) is not destroyed and is read.
  if (req.destroyed || req.aborted || !req.socket || req.socket.destroyed) {
    return Promise.resolve({ error: "aborted" });
  }
  return new Promise((resolve) => {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    let timer = null;
    let settled = false;
    const settle = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("aborted", onGone);
      req.removeListener("close", onGone);
      req.removeListener("error", onGone);
      resolve(out);
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => settle({ error: "idle" }), ECHO_LIMITS.idleMs);
    };
    function onData(chunk) {
      bytes += chunk.length;
      if (bytes > ECHO_LIMITS.maxBodyBytes) return settle({ error: "too_large" });
      hash.update(chunk);
      arm();
    }
    function onEnd() { settle({ bytes, sha256: hash.digest("hex") }); }
    function onGone() { settle({ error: "aborted" }); }
    arm();
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onGone);
    req.on("close", onGone);
    req.on("error", onGone);
  });
}

function frontDoorSeen(req) {
  const h = req.headers;
  const xff = typeof h["x-forwarded-for"] === "string" ? h["x-forwarded-for"].split(",") : [];
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  return {
    method: req.method,
    path: cutTo(req.originalUrl, ECHO_PATH_CHARS),
    host_header: cutHeader(h.host),
    x_original_host: cutHeader(h[frontDoor.HOST_HEADER]),
    x_forwarded_host: cutHeader(h["x-forwarded-host"]),
    x_yc_client_ip: cutHeader(h[frontDoor.CLIENT_IP_HEADER]),
    cf_connecting_ip: cutHeader(h["cf-connecting-ip"]),
    // the LAST elements when there are more: the trusted hop appends at the end
    x_forwarded_for: xff.slice(-ECHO_XFF_MAX).map((s) => s.trim().slice(0, ECHO_HEADER_CHARS)),
    x_forwarded_proto: cutHeader(h["x-forwarded-proto"]),
    cf_worker: cutHeader(h["cf-worker"]),
    cf_ray_present: typeof h["cf-ray"] === "string",
    content_length: cutHeader(h["content-length"]),
    transfer_encoding: cutHeader(h["transfer-encoding"]),
    content_type: cutHeader(h["content-type"]),
    secret_header_present: frontDoor.HEADER in h
      || raw.some((name, i) => i % 2 === 0 && String(name).toLowerCase() === frontDoor.HEADER),
  };
}

async function frontDoorEcho(req, res) {
  const started = Date.now();
  const what = `${req.method} /api/readonly/front-door`;
  const refuse = (status, error) => {
    logQuery(req, { sql_text: what, duration_ms: Date.now() - started, status: "error", error_text: error });
    res.status(status).json({ ok: false, error });
  };

  let body = null;
  if (req.method === "POST") {
    if (Buffer.isBuffer(req.body)) {
      // a raw parser ahead of this route (routes/badge-ask-route.js) buffered it whole
      body = {
        bytes: req.body.length,
        sha256: crypto.createHash("sha256").update(req.body).digest("hex"),
        note: "buffered upstream",
      };
    } else if (req._body === true || req.readableEnded) {
      // a global parser (server.js: express.json / express.urlencoded) consumed it
      body = { bytes: null, sha256: null, note: "parsed upstream" };
    } else {
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > ECHO_LIMITS.maxBodyBytes) {
        return refuse(413, `Body too large (limit ${ECHO_LIMITS.maxBodyBytes} bytes)`);
      }
      const out = await hashRequestBody(req);
      if (out.error === "aborted") {
        // the client is gone: nobody to answer
        logQuery(req, { sql_text: what, duration_ms: Date.now() - started, status: "error", error_text: "upload aborted" });
        return undefined;
      }
      if (out.error === "too_large") return refuse(413, `Body too large (limit ${ECHO_LIMITS.maxBodyBytes} bytes)`);
      if (out.error === "idle") return refuse(408, `No body data for ${ECHO_LIMITS.idleMs} ms`);
      body = out;
    }
  }

  const host = frontDoor.hostOf(req);
  logQuery(req, { sql_text: what, row_count: 1, duration_ms: Date.now() - started, status: "success" });
  return res.json({
    ok: true,
    commit: appBuild.commit || null,
    mode: frontDoor.modeOf(req),
    from_front_door: frontDoor.isFromFrontDoor(req),
    host: cutHeader(String(host)),
    host_kind: frontDoor.kindOfHostFor(req.tenant, host),
    // the tenant this request was entered as (server.js) — the key's own: null when the request carries none
    tenant: tenant.isTenant(req.tenant) ? { id: req.tenant.id, slug: req.tenant.slug } : null,
    client_ip: cutHeader(String(frontDoor.clientIpOf(req))),
    req_ip: cutHeader(req.ip == null ? null : String(req.ip)),
    socket: { address: req.socket?.remoteAddress ?? null, loopback: frontDoor.isLoopback(req) },
    seen: frontDoorSeen(req),
    body,
  });
}

router.use("/api/readonly/front-door", frontDoorEchoGuard);
router.get("/api/readonly/front-door", readonlyApiKeyAuth, requireKeyScope("sql.ro"), frontDoorEcho);
router.post("/api/readonly/front-door", readonlyApiKeyAuth, requireKeyScope("sql.ro"), frontDoorEcho);

// ─── POST /api/readonly/no-ambient-probe ─────────────────────────────
// The positive control of the no-ambient tally (tenancy T8c). Config read
// with no tenant in context is COUNTED by call site and logged once per new
// site, `[tenant] no ambient: <file>:<function>` (lib/tenant.js). That list
// being EMPTY is the gate for inserting the first second `tenants` row — and
// an empty list proves nothing while the line has never been seen to fire in
// production. This route makes it fire, on purpose: one real
// tenant.currentOrOnly('probe:no-ambient') made OUTSIDE any ambient
// (tenant.probeNoAmbient), so the count and the log line are the real ones,
// and it answers what the tally now holds for that hint. The line names this
// file and noAmbientProbe; it is logged ONCE per instance (a site is new
// once), so a second call on the same instance counts and logs nothing new.
//
// It reads no table and no setting and changes nothing but the tally and the
// usual readonly_query_log row. Once a minute per ROOT key (a child spends
// its parent's minute), per tenant: the probe is a deploy check, not a
// monitor. Not on lib/frontDoor.js DIRECT_PATHS — it is called like every
// other key route. With two tenants registered the same call answers
// code NO_TENANT: that is the tally's last line, not a fault of the probe.
const probeLimited = makeLimiter(60 * 1000, 1);

function noAmbientProbe(req, res) {
  const started = Date.now();
  const what = "POST /api/readonly/no-ambient-probe";
  res.set("Cache-Control", "no-store");
  if (probeLimited(tenantKey(req, req.auth.rootKeyId ?? req.auth.keyId))) {
    logQuery(req, { sql_text: what, duration_ms: Date.now() - started, status: "error", error_text: "rate limited" });
    return res.status(429).set("Retry-After", "60").json({ ok: false, error: "The no-ambient probe runs once a minute per key" });
  }
  const tally = tenant.probeNoAmbient();
  logQuery(req, { sql_text: what, row_count: 1, duration_ms: Date.now() - started, status: "success" });
  return res.json({ ok: true, commit: appBuild.commit || null, revision: process.env.K_REVISION || null, ...tally });
}

router.post("/api/readonly/no-ambient-probe", readonlyApiKeyAuth, requireKeyScope("sql.ro"), noAmbientProbe);

module.exports = router;
module.exports.aiReadableSetting = settingsRead.aiReadableSetting;
module.exports.poolsOf = poolsOf;               // routes/mcp.js: a connection's pools (the developer level's tools — a level not offered yet, lib/mcpLevels.js)
module.exports.ECHO_LIMITS = ECHO_LIMITS;      // test seam (tests/frontDoorEcho.test.js)
module.exports.ECHO_PROOF_TYPE = ECHO_PROOF_TYPE;