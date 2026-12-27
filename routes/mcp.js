// routes/mcp.js — Casey v2 S5a: the MCP server (ref/CASEY_V2_DESIGN.md §4.9; as
// built §9 S5a). Auto-mounts (routes/).
//
//   POST /mcp   Streamable HTTP, JSON-RPC (initialize, tools/list, tools/call)
//   GET  /mcp   405 — no server-to-client stream: the server is STATELESS
//   DELETE /mcp 405 — no session to end
//
// IDENTITY: a SESSION KEY (ycro_) in X-Readonly-Api-Key — lib/auth.readonly's
// readonlyApiKeyAuth, exactly as the readonly routes (expiry, revocation, the
// parent cascade, the audit of a refused key); the catalog classifies the
// route as class `key`. The tools a key sees and may call follow its SCOPES
// (services/mcp/tools.js). No JWT ever rides here (the shell's JWT rides only
// apiSend); a machine key (yck_) is not a session identity and is refused.
// Claude Code: claude mcp add --transport http yisracase https://app.4lsg.com/mcp
//              --header "X-Readonly-Api-Key: ycro_…"
//
// STATELESS: a fresh Server + transport per request, no session id, JSON
// answers (no SSE), so Cloud Run's many instances share nothing. The body is
// the app's global JSON parser's (server.js, 10 MB) — a per-route parser
// would be an unclassifiable middleware to lib/routeCatalog. 60 requests a
// minute per key (lib/rateLimiter, in-process like every limiter here).
//
// A tool refusal is a CallToolResult with isError (the route's message), not a
// JSON-RPC error; an unknown method is the SDK's -32601.
//
// A SECOND IDENTITY since MCP OAuth P1b-4 (ref/MCP_OAUTH_DESIGN.md §4.2): the
// gate is lib/auth.mcp.js — a session key as above, unchanged, or (only while
// the setting mcp_oauth_enabled is on) a connected AI app's bearer token,
// which runs as the person who approved it. A connection gets its own tools
// (services/mcp/grantTools.js), its own limiter bucket and its own log
// (mcp_call_log); its tool context is built from nothing — no header the
// client sent reaches a tool.
'use strict';

const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { mcpAuth } = require('../lib/auth.mcp');
const { makeLimiter, tenantKey, getClientIp } = require('../lib/rateLimiter');
const { keyAllows } = require('../lib/capabilities');
const appBuild = require('../lib/appBuild');
const mcpTools = require('../services/mcp/tools');
const grantTools = require('../services/mcp/grantTools');
const queryLog = require('../services/devTools/queryLog');
const readonlySql = require('../services/devTools/readonlySql');
const settingsRead = require('../services/devTools/settings');
const scratch = require('../services/devTools/scratch');

const router = express.Router();
const SERVER_INFO = Object.freeze({ name: 'yisracase', version: '0.5.0' });
const limited = makeLimiter(60 * 1000, 60);

/**
 * A readonly_query_log row for an IN-PROCESS tool (the review reads), written by the table's one writer
 * (services/devTools/queryLog.js) with the columns the readonly route's log has — api_key_id, ip,
 * user_agent, sql_text, params_json, row_count, duration_ms, status, sensitive_key, error_text; proven
 * against the real table by tests/mcpAudit.mysql.test.js (review r1: the first draft named columns the
 * table does not have, and a stub hid it). It THROWS on failure: the caller fails closed — the only audit
 * of reading another user's chat must exist before the chat is handed over.
 */
async function logTool(req, { tool, params, status = 'success', rowCount = null, durationMs = 0, error = null }) {
  await queryLog.write(
    req.db,
    { apiKeyId: req.auth.keyId },
    { ip: req.ip || null, userAgent: req.headers['user-agent'], sensitive: keyAllows(req.auth, 'sql.ro.sensitive') },   // a session key's scope, judged here: the writer never asks keyAllows
    { sql_text: `mcp ${tool}`, params_json: params || {}, row_count: rowCount, duration_ms: durationMs, status, error_text: error == null ? null : String(error).slice(0, 2000) });
}

function toolCtx(req) {
  return {
    db: req.db, app: req.app, auth: req.auth, tenant: req.tenant, rawKey: req.get('x-readonly-api-key'), ip: req.ip || null,
    headers: req.headers || {}, port: Number(process.env.PORT) || 8080, via: 'mcp',
    build: { build: appBuild.build, revision: appBuild.revision, commit: appBuild.commit, started_at: appBuild.startedAt },   // in-process: no loopback to the public route with the key header
    log: (entry) => logTool(req, entry),
  };
}

/** The tool context of a CONNECTION: nothing of the client's request but its address and its user-agent text — for the log, and named on api_get's loopback call (X-Forwarded-For, User-Agent). */
function grantCtx(req) {
  const levels = req.auth && req.auth.mcpGrant && Array.isArray(req.auth.mcpGrant.levels) ? req.auth.mcpGrant.levels : [];
  return {
    db: req.db, app: req.app, auth: req.auth, tenant: req.tenant, ip: getClientIp(req) || null,   // the address the audit rows use (front-door aware)
    headers: {}, userAgent: String(req.headers['user-agent'] || 'unknown'), port: Number(process.env.PORT) || 8080, via: 'mcp',
    connection: req.mcpConnection || null,
    build: { build: appBuild.build, revision: appBuild.revision, commit: appBuild.commit, started_at: appBuild.startedAt },
    // The developer level's calls, handed over only while the gate found the level LIVE on this request
    // (lib/auth.mcp.js → resolveAccess: shipped, inside its 30 days, the person may hold it now). Functions
    // closed over the request: a tool passes the statement or the key, never who is asking or which pool.
    ...(levels.includes('dev') ? { dev: devCalls(req) } : {}),
  };
}

// ── A CONNECTION's developer calls (MCP OAuth P1c-2b, P1c-3a) ───────────────
// The second caller of services/devTools/. Reached only through grantCtx's
// `dev`, by the developer level's tools (services/mcp/grantTools.js) — a level
// offered only while lib/mcpLevels.js lists it (it does, since P1c-3b).
//   who     the connection and the person it acts as, from the gate's own
//           req.auth (lib/auth.mcp.js) — never from an argument;
//   pools   the request's tenant's, from the one place the read-only pool is
//           asked for (routes/api.readonly.js poolsOf);
//   sensitive   an explicit `true` from the caller of these functions, which
//           is what will know the connection's level. Anything else is no.
//   answer  { status, body } as data — nothing here writes it anywhere. The
//           body's rows are the pool's own values, and one JSON cannot hold
//           (a BigInt; an answer past the engine's string limit) makes the
//           writer throw: whoever turns the body into text does it inside its
//           own try and answers the caller with an error, as the session-key
//           routes do (routes/api.readonly.js) — never a call left waiting.
function grantCaller(req) {
  const grant = req.auth && req.auth.mcpGrant;
  if (!grant) throw new TypeError('mcp: not a connection\'s request');
  return { grantId: grant.id, userId: req.auth.userId };
}
const grantClient = (req) => ({ ip: getClientIp(req) || null, userAgent: req.headers['user-agent'] });

/** One read-only statement for a connection. → { status, body } (services/devTools/readonlySql.js run). */
function grantSql(req, { sensitive, sql, params, maxRows, timeoutMs } = {}) {
  const caller = grantCaller(req);
  return readonlySql.run({ ...require('./api.readonly').poolsOf(req), caller, sensitive: sensitive === true, client: grantClient(req), sql, params, maxRows, timeoutMs });
}

/** The settings list without its secrets, for a connection. → { status, body } (services/devTools/settings.js read). */
function grantSettings(req, { sensitive } = {}) {
  const caller = grantCaller(req);
  return settingsRead.read({ ...require('./api.readonly').poolsOf(req), caller, sensitive: sensitive === true, client: grantClient(req) });
}

/** One scratch key written or deleted for a connection. → { status, body } (services/devTools/scratch.js put / remove). On the database the gate found the connection in, as the route's is the key's. */
function grantScratch(req, op, { ns, k, v, meta } = {}) {
  const caller = grantCaller(req);
  if (op !== 'put' && op !== 'remove') throw new TypeError('mcp: scratch is put or remove');
  return scratch[op]({ db: req.db, caller, client: grantClient(req), ns, k, ...(op === 'put' ? { v, meta } : {}) });
}

/**
 * The readonly_query_log row of an in-process developer tool of a CONNECTION (the review reads), opened BEFORE
 * the tool reads anything — logTool's counterpart under grant_id, through the one opener the shared bodies use.
 * → queryLog.begin's answer: { ok: true, end } | { ok: false, refusal } (503 NOT_LOGGED: nothing was read; on a
 * table scripts/readonlyQueryLogGrant.js has not run on, that is every call).
 */
function grantLogOpen(req, { tool, params } = {}) {
  return queryLog.begin('[mcp] developer tool log failed:', req.db, grantCaller(req), { ...grantClient(req), sensitive: true }, { sql_text: `mcp ${tool}`, params_json: params || {} });
}

/**
 * What the developer level's tools may call, for THIS request. `sensitive: true` is written here and nowhere a
 * tool can reach: the sensitive tier is what the level means (§5); the secret tier stays refused by the body.
 * Each property is picked by name — nothing a tool passes can name the caller, the pools or the tier.
 */
function devCalls(req) {
  return Object.freeze({
    sql: (a = {}) => grantSql(req, { sensitive: true, sql: a.sql, params: a.params, maxRows: a.maxRows, timeoutMs: a.timeoutMs }),
    settings: () => grantSettings(req, { sensitive: true }),
    scratchPut: (a = {}) => grantScratch(req, 'put', { ns: a.ns, k: a.k, v: a.v, meta: a.meta }),
    scratchDelete: (a = {}) => grantScratch(req, 'remove', { ns: a.ns, k: a.k }),
    logOpen: (a = {}) => grantLogOpen(req, { tool: a.tool, params: a.params }),
  });
}

router.post("/mcp", mcpAuth, async (req, res) => {
  const grant = req.auth.mcpGrant || null;   // set only by lib/auth.mcp.js, for a connected AI app
  if (limited(tenantKey(req, grant ? `g:${grant.id}` : `k:${req.auth.rootKeyId ?? req.auth.keyId}`))) return res.status(429).json({ error: `Too many MCP requests — 60 a minute per ${grant ? 'connection' : 'key'}` });
  // A JSON-RPC BATCH (an array body) would run up to 100 calls at once past the limiter (review r1 S1); protocol
  // 2025-06-18 dropped batching and Claude Code sends none. One message per request.
  if (Array.isArray(req.body)) return res.status(400).json({ jsonrpc: '2.0', error: { code: -32600, message: 'One JSON-RPC message per request — batches are not accepted' }, id: null });
  // The connect-time words follow the connection's tool list: asked only for the one message that carries them.
  const filing = !!grant && !!req.body && req.body.method === 'initialize' && (await grantTools.readyFor(grantCtx(req))).has('snippet_save');
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} }, ...(grant ? { instructions: grantTools.instructionsFor(req.auth, { filing }) } : {}) });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: grant ? grantTools.definitionsFor(req.auth, await grantTools.readyFor(grantCtx(req))) : mcpTools.definitionsFor(req.auth) }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => (grant
    ? grantTools.callFor(req.auth, grantCtx(req), r.params.name, r.params.arguments)
    : mcpTools.callFor(req.auth, toolCtx(req), r.params.name, r.params.arguments)));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] request error:', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
router.get("/mcp", mcpAuth, (req, res) => { res.set('Allow', 'POST'); res.status(405).json({ error: 'The MCP server is stateless: no server stream to open. POST JSON-RPC to /mcp.' }); });
router.delete("/mcp", mcpAuth, (req, res) => { res.set('Allow', 'POST'); res.status(405).json({ error: 'The MCP server is stateless: no session to end.' }); });

module.exports = router;
module.exports.grantSql = grantSql;             // reached by a tool only through grantCtx's `dev` (above)
module.exports.grantSettings = grantSettings;
module.exports.grantScratch = grantScratch;
module.exports.grantLogOpen = grantLogOpen;
module.exports.grantCtx = grantCtx;
module.exports.logTool = logTool;   // tests/mcpAudit.mysql.test.js runs it against the real readonly_query_log
