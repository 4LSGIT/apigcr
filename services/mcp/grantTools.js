// services/mcp/grantTools.js
//
// MCP OAuth P1b-4 — the tools /mcp offers a CONNECTION: a connected AI app
// acting as the person who approved it (ref/MCP_OAUTH_DESIGN.md §5, §12
// P1b-4). The session-key tools are services/mcp/tools.js; the two lists
// share nothing but the result helpers — a key holds scopes, a connection
// holds levels, and no tool here is ever judged by keyAllows (it reads absent
// scopes as the legacy full surface).
//
//   always   whoami — the person, the connection, its levels, its tools
//   read     lookup_routes, read_source, search_docs — the route catalog, the
//            deployed tree and the manual (Casey's S1 tools, run in this
//            process as the person). None of them reads a record.
//
// No tool here calls a route: the record reads (api_get, sql_read) are P1b-5.
//
// EVERY CALL IS LOGGED FIRST (mcp_call_log): the row is inserted before the
// tool runs — if it cannot be written the tool does not run — and updated
// after. A call to a tool that does not exist, or that this connection's
// levels do not open, is a `refused` row. The arguments are stored as JSON
// text cut at 4 KB; no header and no token is ever part of them.
'use strict';

const { ok, err, cutBytes } = require('./tools');

const ARGS_CAP = 4096;   // bytes of the arguments kept in the log
const LEVEL_READ = 'read';

const TOOLS = [
  {
    name: 'whoami', level: null,
    description: 'Who this connection is: the person it acts as (user id, username, roles, capabilities), the connected app, the levels the person gave it, the tools those levels open, and the build this instance runs. Call it first.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  { name: 'lookup_routes', level: LEVEL_READ, casey: 'lookup_routes', note: 'No tool of this connection calls an app route yet: the `you` verdicts are dropped; the catalog is the fact.' },
  { name: 'read_source', level: LEVEL_READ, casey: 'read_source' },
  { name: 'search_docs', level: LEVEL_READ, casey: 'search_docs' },
];

const levelsOf = (auth) => (auth && auth.mcpGrant && Array.isArray(auth.mcpGrant.levels) ? auth.mcpGrant.levels : []);

/** May this connection call the tool? A null level = any connection; otherwise the level must be live on the grant. */
function allowed(tool, auth) {
  return !!(auth && auth.mcpGrant) && (tool.level == null || levelsOf(auth).includes(tool.level));
}

function caseyTool(name) {
  const tools = require('../casey/tools'); // lazy require (convention)
  return tools.TOOLS.find((t) => t.name === name);
}

/** [{ name, description, inputSchema }] for THIS connection. */
function definitionsFor(auth) {
  return TOOLS.filter((t) => allowed(t, auth)).map((t) => {
    if (t.casey) { const c = caseyTool(t.casey); return { name: t.name, description: c.description + (t.note ? ` ${t.note}` : ''), inputSchema: c.input_schema }; }
    return { name: t.name, description: t.description, inputSchema: t.input_schema };
  });
}

/** The arguments as the log keeps them: JSON text, cut at ARGS_CAP bytes. */
function argsForLog(args) {
  let text;
  try { text = JSON.stringify(args === undefined ? {} : args); } catch (_) { text = '"[unserializable]"'; }
  if (typeof text !== 'string') text = '{}';
  const c = cutBytes(text, ARGS_CAP);
  return { text: c.text, truncated: c.cut ? 1 : 0 };
}

/** INSERT the call's row → its id. Throws when it cannot be written: the caller must not run the tool. */
async function logStart(ctx, { tool, args, outcome = 'started', error = null }) {
  const a = argsForLog(args);
  const done = outcome !== 'started';
  const [r] = await ctx.db.query(
    `INSERT INTO mcp_call_log
       (grant_id, user_id, mcp_client_id, tool, args, args_truncated, outcome, error, duration_ms, request_ip, user_agent, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${done ? 'UTC_TIMESTAMP()' : 'NULL'})`,
    [ctx.auth.mcpGrant.id, ctx.auth.userId, ctx.auth.mcpGrant.clientId, String(tool).slice(0, 64), a.text, a.truncated, outcome,
      error == null ? null : String(error).slice(0, 500), done ? 0 : null, ctx.ip ? String(ctx.ip).slice(0, 64) : null, ctx.userAgent ? String(ctx.userAgent).slice(0, 255) : null]
  );
  const id = r && r.insertId;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('mcp_call_log: the row was not written');   // no row, no run
  return id;
}

/** Close the call's row. Never throws: the tool has run; a row left at `started` says the report was lost. */
async function logFinish(ctx, id, { outcome, error = null, durationMs }) {
  try {
    await ctx.db.query(
      `UPDATE mcp_call_log SET outcome = ?, error = ?, duration_ms = ?, finished_at = UTC_TIMESTAMP() WHERE id = ?`,
      [outcome, error == null ? null : String(error).slice(0, 500), durationMs, id]
    );
  } catch (e) {
    console.error('[mcp] call log update failed:', e && e.message);
  }
}

async function whoami(ctx) {
  const tools = require('../casey/tools'); // lazy require (convention)
  const env = await tools.runTool('whoami', ctx, {});
  if (!env.ok) throw new Error(`${env.error.code}: ${env.error.message}`);
  const me = env.data;
  const c = ctx.connection || {};
  return {
    identity: 'connection',
    user_id: me.user_id, username: me.username, roles: me.roles, capabilities: me.capabilities,
    connection: { grant_id: ctx.auth.mcpGrant.id, app: c.clientName || c.clientUrl || null, app_id: c.clientUrl || null, levels: levelsOf(ctx.auth).slice() },
    tools: TOOLS.filter((t) => allowed(t, ctx.auth)).map((t) => t.name),
    note: 'A connected AI app acting as this person'
      + (c.withoutSuperuser ? ', without their superuser role' : '')
      + '. The capabilities are the person\'s; this connection uses only the tools listed, reads only, and changes nothing.',
    build: ctx.build || null,
  };
}

/** Run one tool for THIS connection → an MCP CallToolResult. Never throws. */
async function callFor(auth, ctx, name, args) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const t = typeof name === 'string' ? TOOLS.find((x) => x.name === name) : null;
  const refusal = !t ? `unknown tool ${JSON.stringify(String(name)).slice(0, 80)}`
    : !allowed(t, auth) ? `${t.name} needs the '${t.level}' level; this connection holds ${JSON.stringify(levelsOf(auth))}. The person can change that on their Connections page.`
      : null;
  let id;
  try {
    id = await logStart(ctx, { tool: t ? t.name : String(name), args: input, ...(refusal ? { outcome: 'refused', error: refusal } : {}) });
  } catch (e) {
    console.error('[mcp] call log insert failed — the call was not run:', e && e.message);
    return err('TOOL_FAILED: the call could not be logged, so it was not run. Try again.');
  }
  if (refusal) return err(refusal);

  const started = Date.now();
  let result; let failure = null;
  try {
    if (t.casey) {
      const tools = require('../casey/tools'); // lazy require (convention)
      const env = await tools.runTool(t.casey, ctx, input);
      if (!env.ok) { failure = `${env.error.code}: ${env.error.message}`; result = err(failure); } else {
        let data = env.data;
        if (t.casey === 'lookup_routes' && data && Array.isArray(data.rows)) data = { ...data, rows: data.rows.map(({ you, ...r }) => r), note: t.note };
        result = ok(data, { untrusted: !!env.untrusted });
      }
    } else {
      result = ok(await whoami(ctx));
    }
  } catch (e) {
    failure = `TOOL_FAILED: ${String(e && e.message || e)}`;
    result = err(failure);
  }
  await logFinish(ctx, id, { outcome: failure ? 'error' : 'ok', error: failure, durationMs: Date.now() - started });
  return result;
}

module.exports = { TOOLS, ARGS_CAP, allowed, definitionsFor, callFor, argsForLog, logStart, logFinish };
