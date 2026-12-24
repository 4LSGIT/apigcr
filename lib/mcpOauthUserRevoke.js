// lib/mcpOauthUserRevoke.js
//
// MCP OAuth P1a-4 — a person's AI-app connections end when their password
// changes or they are disabled (ref/MCP_OAUTH_DESIGN.md §7.3, §12).
//
// A connection is a standing sign-in: it was approved by someone who knew the
// password then. A new password — changed, reset by an emailed link, or set
// by an admin — means "whoever had the old one is out", and that has to
// include what they connected. A disabled person's connection is already
// refused at its next token request (grantProblem); ending it here makes the
// record say so, and clears the one piece of token material kept at rest.
//
// The routes call this BEFORE their own UPDATE and let a throw fail the
// request (services/mcpOauthTokens.revokeUserGrants says why). It runs whatever
// `mcp_oauth_enabled` says: a connection made while the setting was on must
// not come back to life when it is turned on again.
'use strict';

/**
 * endConnections(req, userId, reason) → ids ended.
 * reason: 'password_change' | 'user_disabled'. Audited (tool mcpOauth) only when something ended.
 */
async function endConnections(req, userId, reason) {
  const tokens = require('../services/mcpOauthTokens');   // lazy require (convention)
  const a = req.auth || {};
  const by = Number.isInteger(a.userId) ? a.userId : null;   // null: the public reset link
  const ids = await tokens.revokeUserGrants(req.db, userId, reason, by);
  if (ids.length) {
    try {
      await require('./auth.superuser').auditAdminAction(req.db, {   // lazy require (convention)
        tool: 'mcpOauth', userId: by, username: a.username ?? null,
        route: req.route ? req.route.path : req.path, method: req.method, status: 'grants_revoked',
        ip: String(require('./rateLimiter').getClientIp(req) || '').slice(0, 45) || null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
        details: { reason, user: userId, grants: ids },
      });
    } catch (err) {
      console.error('[mcpOauth] revoke audit failed:', err && err.message);
    }
  }
  return ids;
}

module.exports = { endConnections };
