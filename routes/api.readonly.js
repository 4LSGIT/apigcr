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
const { isReadOnlyQuery, hasFileExfilClause, unsafeForm, finalText, executableComment, deniedTable } = require("../lib/sqlGuard");
const { KEY_SCOPES, keyAllows } = require("../lib/capabilities");
const reg = require("../lib/settingsRegistry");
const frontDoor = require("../lib/frontDoor");
const appBuild = require("../lib/appBuild");
const { makeLimiter, tenantKey } = require("../lib/rateLimiter");

const SENSITIVE_SCOPE = "sql.ro.sensitive";
// Explicit scope: a legacy NULL-scopes key does not hold it (lib/capabilities).
const holdsSensitive = (req) => keyAllows(req.auth, SENSITIVE_SCOPE);

const DEFAULT_MAX_ROWS  = 5000;
const HARD_MAX_ROWS     = 20000;
const DEFAULT_TIMEOUT   = 30_000;
const HARD_MAX_TIMEOUT  = 120_000;

const ipOf = (req) =>
  req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress;

function clamp(n, min, max, fallback) {
  const x = Number(n);
  if (!Number.isFinite(x)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(x)));
}

// Fire-and-forget log to readonly_query_log. Uses the main pool
// (req.db) — the RO pool physically can't INSERT.
function logQuery(req, fields) {
  const sql = `
    INSERT INTO readonly_query_log
      (api_key_id, ip, user_agent, sql_text, params_json,
       row_count, duration_ms, status, sensitive_key, error_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const params = [
    req.auth?.keyId ?? null,
    ipOf(req),
    (req.headers["user-agent"] || "unknown").slice(0, 512),
    fields.sql_text ?? "",
    fields.params_json ? JSON.stringify(fields.params_json) : null,
    fields.row_count ?? null,
    fields.duration_ms ?? null,
    fields.status,
    holdsSensitive(req) ? 1 : 0,
    fields.error_text ?? null,
  ];
  req.db.query(sql, params)
    .catch(err => console.error("[api.readonly] query-log insert failed:", err.message));
}

router.post("/api/readonly/sql", readonlyApiKeyAuth, requireKeyScope("sql.ro"), async (req, res) => {
  const started = Date.now();
  const { sql, params, maxRows, timeoutMs } = req.body || {};

  if (!sql || typeof sql !== "string" || !sql.trim()) {
    logQuery(req, {
      sql_text: String(sql || ""), params_json: params,
      status: "rejected_empty", duration_ms: Date.now() - started,
    });
    return res.status(400).json({ error: "Missing sql" });
  }

  // The request's shape first (lib/sqlGuard): then every check below reads
  // `text` — the statement with its values written in — and `text` is what
  // runs. Never check `sql` and send `sql` + params: the two can differ.
  const form = unsafeForm(sql, params);
  if (form) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_unsafe_form", duration_ms: Date.now() - started,
    });
    return res.status(400).json({ error: form });
  }
  let text;
  try { text = finalText(sql, params); }
  catch (e) {   // the driver refuses to write some values where they stand
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_unsafe_form", duration_ms: Date.now() - started, error_text: String(e && e.message || e).slice(0, 500),
    });
    return res.status(400).json({ error: "a parameter cannot be written into the statement where its placeholder stands" });
  }

  if (!isReadOnlyQuery(text)) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_not_readonly", duration_ms: Date.now() - started,
    });
    return res.status(400).json({
      error: "Read-only required. First keyword must be SELECT / SHOW / DESCRIBE / DESC / EXPLAIN.",
    });
  }
  if (hasFileExfilClause(text)) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_file_exfil", duration_ms: Date.now() - started,
    });
    return res.status(400).json({ error: "INTO OUTFILE / INTO DUMPFILE not allowed" });
  }
  if (executableComment(text)) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_unsafe_form", duration_ms: Date.now() - started,
    });
    return res.status(400).json({ error: "/*! … */ (a comment the server executes) is not allowed" });
  }
  // Withheld tables (lib/sqlGuard): SECRET (credentials — no key, ever; RO
  // keys must not escalate to internal-API or ingest authority) and
  // SENSITIVE (content — only under sql.ro.sensitive).
  const denied = deniedTable(text, { sensitive: holdsSensitive(req) });
  if (denied && denied.tier === "secret") {
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_secret_table", duration_ms: Date.now() - started,
    });
    return res.status(400).json({ error: `${denied.table} is not readable through this endpoint (use the SU db console)` });
  }
  if (denied) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      status: "rejected_sensitive_table", duration_ms: Date.now() - started,
    });
    return res.status(403).json({
      error: `${denied.table} needs the '${SENSITIVE_SCOPE}' scope — a short-lived sensitive session key (Admin → Session Keys)`,
      missingScope: SENSITIVE_SCOPE,
      table: denied.table,
    });
  }

  const rowCap  = clamp(maxRows,  1, HARD_MAX_ROWS,    DEFAULT_MAX_ROWS);
  const timeout = clamp(timeoutMs, 1, HARD_MAX_TIMEOUT, DEFAULT_TIMEOUT);

  let conn;
  try {
    // A table a migration just added is granted first (lib/roGrants.js: at most once a minute, bounded, never rejects).
    await require("../lib/roGrants").reconcileSoon(tenantDb.getDb(req.tenant), tenantDb.getRoDb(req.tenant));
    conn = await tenantDb.getRoDb(req.tenant).getConnection();
    await require("../lib/roGrants").freshRights(conn);   // the rights the account has now, not when the connection was opened
    await conn.query("SET SESSION MAX_EXECUTION_TIME = ?", [timeout]);
    const [rows, fields] = await conn.query(text);   // the checked text, no values

    const isArrayResult = Array.isArray(rows);
    const fullRowCount  = isArrayResult ? rows.length : null;
    const truncated     = isArrayResult && fullRowCount > rowCap;
    const payloadRows   = isArrayResult && truncated ? rows.slice(0, rowCap) : rows;

    const fieldMeta = Array.isArray(fields)
      ? fields.map(f => ({ name: f.name, type: f.columnType }))
      : null;

    logQuery(req, {
      sql_text: sql, params_json: params,
      row_count: fullRowCount, duration_ms: Date.now() - started,
      status: "success",
    });

    res.json({
      ok: true,
      rows: payloadRows,
      fields: fieldMeta,
      rowCount: fullRowCount,
      truncated,
      durationMs: Date.now() - started,
    });
  } catch (err) {
    logQuery(req, {
      sql_text: sql, params_json: params,
      duration_ms: Date.now() - started,
      status: "error", error_text: err.message,
    });
    res.status(400).json({ error: callerText(err), code: err.code || null });
  } finally {
    if (conn) conn.release();
  }
});

/** MySQL's own words (the caller wrote the SQL), without the account it names; the log keeps the original. */
function callerText(err) {
  const s = String(err.message).replace(/ (?:to|for) user '[^']*'(?:@'[^']*')?/g, "");
  return err.errno === 1142 ? `${s} — a table created in the last minute becomes readable shortly; a withheld table never does` : s;
}

// ─── GET /api/readonly/settings ──────────────────────────────────────
// app_settings is a SECRET table to POST /api/readonly/sql (lib/sqlGuard):
// it holds live credentials, and a statement regex cannot split it by row.
// This endpoint serves the rest, judged by the settings registry in code, so
// a key registered kind 'secret' is withheld the moment it is registered —
// no list to keep in step (a view would need one: a row's is_secret flag is
// not reliable — RingCentral's renewal REPLACEs rc_subscriptions without it).
//
// Served (fail closed — anything not matched is withheld):
//   - a REGISTERED key whose kind is not secret / access / retired
//     (reg.NEVER_SERVED), except AI_WITHHELD below;
//   - an UNREGISTERED row with is_editable = 1 that does not fold onto a
//     registered key (the collation: app_settings.key ignores case and
//     trailing spaces, so 'Quo_Api_Key ' would read as quo_api_key);
//   and in both cases never a row that is secret by either source
//   (reg.isSecret: registry kind or the row's is_secret = 1).
// A secret row's value is also NULLed inside MySQL, so it never reaches
// this process from the read-only pool; the registry filter is the boundary.
// → { ok, settings: [{ key, value, updated_at, registered, kind, home }],
//     count, durationMs }  ordered by key.

// Not credentials by kind, but not for AI sessions: the live Clio 2FA code
// (staff read it through GET /clio-code).
const AI_WITHHELD = Object.freeze(["clio_login_code"]);

function aiReadableSetting(row) {
  const key = row && row.key;
  if (typeof key !== "string") return null;
  if (reg.isSecret(key, row.is_secret)) return null;
  const entry = reg.get(key);
  if (entry) {
    if (reg.NEVER_SERVED.includes(entry.kind) || AI_WITHHELD.includes(key)) return null;
    return { key, value: row.value, updated_at: row.updated_at, registered: true, kind: entry.kind, home: entry.home };
  }
  if (reg.registeredSpelling(key)) return null;
  if (Number(row.is_editable) !== 1) return null;
  return { key, value: row.value, updated_at: row.updated_at, registered: false, kind: "variable", home: "firm" };
}

const SETTINGS_SQL =
  "SELECT `key`, IF(is_secret = 0, `value`, NULL) AS `value`, is_secret, is_editable, updated_at " +
  "FROM app_settings ORDER BY `key`";

router.get("/api/readonly/settings", readonlyApiKeyAuth, requireKeyScope("sql.ro"), async (req, res) => {
  const started = Date.now();
  let conn;
  try {
    conn = await tenantDb.getRoDb(req.tenant).getConnection();
    await conn.query("SET SESSION MAX_EXECUTION_TIME = ?", [DEFAULT_TIMEOUT]);
    const [rows] = await conn.query(SETTINGS_SQL);
    const settings = rows.map(aiReadableSetting).filter(Boolean);
    logQuery(req, {
      sql_text: "GET /api/readonly/settings",
      row_count: settings.length, duration_ms: Date.now() - started,
      status: "success",
    });
    res.json({ ok: true, settings, count: settings.length, durationMs: Date.now() - started });
  } catch (err) {
    logQuery(req, {
      sql_text: "GET /api/readonly/settings",
      duration_ms: Date.now() - started,
      status: "error", error_text: err.message,
    });
    res.status(500).json({ error: "settings read failed" });
  } finally {
    if (conn) conn.release();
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
    host_kind: frontDoor.kindOfHost(host),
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
module.exports.aiReadableSetting = aiReadableSetting;
module.exports.ECHO_LIMITS = ECHO_LIMITS;      // test seam (tests/frontDoorEcho.test.js)
module.exports.ECHO_PROOF_TYPE = ECHO_PROOF_TYPE;