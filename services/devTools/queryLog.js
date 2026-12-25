// services/devTools/queryLog.js
//
// MCP OAuth P1c-2 — THE writer of readonly_query_log (ref/MCP_OAUTH_DESIGN.md
// §5 "How the dev tools run", §12 P1c-2). Every route and tool that leaves a
// row there goes through write(): routes/api.readonly.js, routes/api.scratch.js,
// routes/mcp.js's logTool, services/devTools/scratch.js. No other file holds
// an INSERT into the table (tests/devToolsQueryLog.test.js sweeps for one).
//
// WHO MADE THE CALL is an explicit argument, and exactly one of two shapes:
//
//   { apiKeyId }          a session key (readonly_api_keys.id)  → api_key_id
//   { grantId, userId }   a connection (mcp_grants.id) acting as that person
//                                                               → grant_id
//
// callerOf() refuses anything else — both, neither, an id that is not a
// positive integer — so a row always names exactly one. That rule is kept
// HERE, not by a CHECK constraint (scripts/readonlyQueryLogGrant.js says why).
//
// A session key's statement names the columns it always named and never
// `grant_id`: it lands before and after the migration that adds the column. A
// connection's statement names grant_id and needs the migration.
//
// WHETHER THE CALLER COULD READ THE SENSITIVE TABLES (`sensitive_key`) is
// handed in by the caller as a boolean. This file never asks
// lib/capabilities.keyAllows: it reads absent scopes as the legacy surface,
// and a connection has no scopes. Left out (undefined), the column is not
// named and takes its default, 0 — what the scratch routes always wrote.
'use strict';

const TABLE = 'readonly_query_log';
const USER_AGENT_MAX = 512;

const isId = (n) => Number.isSafeInteger(n) && n > 0;

/**
 * { apiKeyId } | { grantId, userId } → { kind: 'key', column: 'api_key_id', id }
 *                                    | { kind: 'grant', column: 'grant_id', id, userId }
 * Throws (code DEV_TOOLS_CALLER) on anything else.
 */
function callerOf(caller) {
  const bad = (why) => Object.assign(new TypeError(`devTools: ${why}`), { code: 'DEV_TOOLS_CALLER' });
  if (!caller || typeof caller !== 'object') throw bad('no caller given');
  const key = caller.apiKeyId != null;
  const grant = caller.grantId != null || caller.userId != null;
  if (key && grant) throw bad('a caller is a session key OR a connection, never both');
  if (key) {
    if (!isId(caller.apiKeyId)) throw bad('apiKeyId must be a positive integer');
    return { kind: 'key', column: 'api_key_id', id: caller.apiKeyId };
  }
  if (grant) {
    if (!isId(caller.grantId) || !isId(caller.userId)) throw bad('a connection is { grantId, userId }, both positive integers');
    return { kind: 'grant', column: 'grant_id', id: caller.grantId, userId: caller.userId };
  }
  throw bad('a caller is { apiKeyId } or { grantId, userId }');
}

/** The INSERT for one caller kind, with or without the sensitive_key column. */
function statementFor(column, withSensitive) {
  const cols = [column, 'ip', 'user_agent', 'sql_text', 'params_json', 'row_count', 'duration_ms', 'status', ...(withSensitive ? ['sensitive_key'] : []), 'error_text'];
  return `INSERT INTO ${TABLE} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
}

/**
 * One row. → the INSERT's promise: it REJECTS when the caller is not one of
 * the two shapes or the table refuses the row, and the caller of write()
 * decides what that means (a route logs and goes on; the review tools fail
 * closed — nothing is handed over without its row).
 *
 *   db      the tenant's read-write handle (the read-only pool cannot INSERT)
 *   caller  { apiKeyId } | { grantId, userId }
 *   client  { ip, userAgent, sensitive? } — the address and user-agent text of
 *           the request; `sensitive` a boolean, or undefined to leave the column out
 *   fields  { sql_text, params_json, row_count, duration_ms, status, error_text }
 *           — params_json is the VALUE (stringified here; a falsy one is NULL)
 */
function write(db, caller, client, fields) {
  // Everything is built INSIDE the promise: write() itself never throws. A
  // value that cannot be made into a row (params_json holding a BigInt or a
  // loop, which JSON.stringify refuses) is a rejection like any other, and no
  // row is written. A request's own values cannot be either: they arrive as JSON.
  return Promise.resolve().then(() => {
    const who = callerOf(caller);
    const c = client || {};
    const f = fields || {};
    const withSensitive = c.sensitive !== undefined;
    const params = [
      who.id,
      c.ip,
      String(c.userAgent || 'unknown').slice(0, USER_AGENT_MAX),
      f.sql_text ?? '',
      f.params_json ? JSON.stringify(f.params_json) : null,
      f.row_count ?? null,
      f.duration_ms ?? null,
      f.status,
      ...(withSensitive ? [c.sensitive ? 1 : 0] : []),
      f.error_text ?? null,
    ];
    return db.query(statementFor(who.column, withSensitive), params);
  });
}

/**
 * write(), fire-and-forget: a failure — the table's, a bad caller's, a value
 * that cannot be written — is one console.error line under `tag`, no row, and
 * nothing else. Never throws, never rejects.
 */
function note(tag, db, caller, client, fields) {
  write(db, caller, client, fields).catch((err) => console.error(tag, err && err.message));
}

module.exports = { TABLE, USER_AGENT_MAX, callerOf, statementFor, write, note };
