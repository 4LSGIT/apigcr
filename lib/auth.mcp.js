// lib/auth.mcp.js
//
// MCP OAuth P1b-4 — the gate of /mcp (ref/MCP_OAUTH_DESIGN.md §4.2, §12 P1b-4).
//
// /mcp has two kinds of caller:
//   a SESSION KEY   X-Readonly-Api-Key: ycro_…   → lib/auth.readonly's
//                   readonlyApiKeyAuth, called as it is — that file is not
//                   edited and nothing about a key's request changes.
//   a CONNECTION    Authorization: Bearer ycoa_… → a connected AI app's access
//                   token (services/mcpOauthTokens.resolveAccess): the request
//                   runs AS THE PERSON who approved the connection, without
//                   the superuser role, inside lib/mcpGrantContext. A
//                   connection that a superuser approved for an AI USER
//                   (ref/MCP_OAUTH_DESIGN.md §14.11) runs as that AI user: its
//                   own users row, its own roles, never its approver's.
//
// DARK: while the setting `mcp_oauth_enabled` is off (or cannot be read) this
// gate IS readonlyApiKeyAuth — a bearer is ignored, exactly as before. The
// same on a host that is not a verified app host: no connector answers there.
//
// When the connector is on:
//   both headers → 400 (which identity was meant is not ours to guess);
//   neither      → 401 with the WWW-Authenticate challenge that names the
//                  protected-resource metadata (RFC 9728) — how a client
//                  learns where to sign in;
//   a bearer that is not a live connection's → the same 401 with
//                  error="invalid_token", and an admin_audit_log row
//                  (tool mcpOauth; no row in mcp_call_log, which needs a grant).
//                  The answer never says WHY: an unknown token, an expired
//                  one and a revoked connection read alike from outside.
//                  A connection token sent in the KEY header is a 400 here,
//                  before the key gate (which records the start of what it
//                  is sent).
// Anything thrown inside the gate is a 500 or 503 — never a way in.
//
// What it sets, for a connection:
//   req.auth = { type:'jwt', userId, username, user_type, user_auth,
//                roles (never `su`), mcpGrant: { id, clientId, levels } }
//   req.mcpConnection = { clientUrl, clientName, withoutSuperuser, aiUser, approvedBy }
//     aiUser: the connection acts as an AI user; approvedBy: users.user of the
//     superuser who approved it (null for a person's own connection)
// Nothing downstream is handed the client's token: the tool context is built
// by routes/mcp.js from nothing (§12, owed by P1b-2's review).
//
// No JWT is minted here. The internal staff token of §4.2 step 4 is minted by
// services/mcp/grantTools.js, per call, for the one tool that calls a route
// (lib/mcpInternalToken.js).
//
// lib/routeCatalog: stamped as class `key` — what /mcp has been since S5a. The
// class says "not a route a staff identity calls", which stays true: a staff
// JWT is not accepted here, and the grant rule names /mcp among its own.
'use strict';

const { readonlyApiKeyAuth } = require('./auth.readonly');
const grantContext = require('./mcpGrantContext');
const { grantRoles } = require('./mcpGrantRule');
const { makeLimiter, getClientIp, tenantKey } = require('./rateLimiter');

// Refusals are audited, but a flood of junk must not fill admin_audit_log: six a minute per address for a
// token that names no connection. A refusal that NAMES one has its own budget, per connection — junk from
// the same address cannot hide it — and one that ENDED a connection is always written.
const junkAuditLimited = makeLimiter(60 * 1000, 6);
const grantAuditLimited = makeLimiter(60 * 1000, 6);
const BEARER_RE = /^Bearer ([A-Za-z0-9_]{1,64})$/i;   // the scheme's case is free (RFC 9110); the token's is not
const CONNECTION_TOKEN_RE = /^yco[car]_/;

function challenge(res, host, error) {
  const parts = [`resource_metadata="https://${host}/.well-known/oauth-protected-resource/mcp"`, 'scope="read"'];
  if (error) parts.unshift(`error="${error}"`);
  res.set('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
  return res.status(401).json({ error: error ? 'This connection is not valid here. Connect again.' : 'Sign in to use this server.' });
}

async function auditRefusal(req, found) {
  const { reason, grantId } = found;
  let ip = null;
  try {
    ip = getClientIp(req);
    if (!found.revoked) {
      const over = grantId != null
        ? grantAuditLimited(tenantKey(req, `mcp-refused-g:${grantId}`))
        : junkAuditLimited(tenantKey(req, `mcp-refused-ip:${ip}`));
      if (over) return;
    }
    const { auditAdminAction } = require('./auth.superuser');   // lazy require (convention)
    await auditAdminAction(req.db, {
      tool: 'mcpOauth', userId: null, username: null, route: '/mcp', method: req.method, status: 401,
      ip: String(ip || '').slice(0, 45) || null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details: { reason, ...(grantId != null ? { grant_id: grantId } : {}), ...(found.revoked ? { ended: true } : {}) },
    });
  } catch (err) {
    console.error('[mcp] audit of a refused token failed:', err && err.message);
  }
}

async function mcpAuth(req, res, next) {
  try {
    return await gate(req, res, next);
  } catch (err) {
    console.error('[mcp] the gate failed:', err && err.message);
    if (!res.headersSent) { res.set('Cache-Control', 'no-store'); res.status(500).json({ error: 'Internal error' }); }
    return undefined;
  }
}

async function gate(req, res, next) {
  let mode = 'off';
  try {
    mode = await require('../services/mcpOauthService').readMode(req.db);   // lazy require (convention)
  } catch (err) {
    console.error('[mcp] the connector setting could not be read — treated as off:', err && err.message);
  }
  if (mode !== 'su' && mode !== 'on') return readonlyApiKeyAuth(req, res, next);

  const host = require('../routes/mcpOauth').appHostOf(req);   // lazy require: the router loads the whole OAuth surface
  if (!host) return readonlyApiKeyAuth(req, res, next);

  const key = req.headers['x-readonly-api-key'];
  const hasKey = key !== undefined;
  const authz = req.headers.authorization;
  if (hasKey && authz !== undefined) {
    res.set('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'Send a session key (X-Readonly-Api-Key) or a connection token (Authorization), not both.' });
  }
  if (hasKey && CONNECTION_TOKEN_RE.test(String(key))) {
    res.set('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'That is a connection token, not a session key: send it as Authorization: Bearer.' });
  }
  if (hasKey) return readonlyApiKeyAuth(req, res, next);   // a session key: nothing of this gate touches its answer
  res.set('Cache-Control', 'no-store');
  if (authz === undefined) return challenge(res, host, null);

  const m = typeof authz === 'string' ? BEARER_RE.exec(authz) : null;
  let found;
  try {
    found = m
      ? await require('../services/mcpOauthTokens').resolveAccess(req.db, { token: m[1], host, mode })   // lazy require (convention)
      : { ok: false, reason: 'token_unknown' };
  } catch (err) {
    console.error('[mcp] the connection could not be checked:', err && err.message);
    return res.status(503).json({ error: 'The connection could not be checked. Try again.' });
  }
  if (!found.ok) {
    await auditRefusal(req, found);
    return challenge(res, host, 'invalid_token');
  }

  const grant = Object.freeze({ id: found.grant.id, clientId: found.grant.clientId, levels: Object.freeze(found.grant.levels.slice()) });
  req.auth = {
    type: 'jwt',
    userId: found.user.id,
    username: found.user.username,
    user_type: found.user.user_type,
    user_auth: found.user.user_auth,
    roles: grantRoles(found.user.roles),
    mcpGrant: grant,
  };
  req.mcpConnection = Object.freeze({
    clientUrl: found.grant.clientUrl, clientName: found.grant.clientName, withoutSuperuser: !!found.user.su,
    aiUser: found.user.ai === true, approvedBy: found.grant.approvedBy == null ? null : found.grant.approvedBy,
  });
  return grantContext.run(grant, next);
}

// Casey v2 S0 — lib/routeCatalog.js reads this stamp (see the header).
mcpAuth.authMeta = Object.freeze({ kind: 'key', allowExpired: false });

module.exports = { mcpAuth, BEARER_RE };
