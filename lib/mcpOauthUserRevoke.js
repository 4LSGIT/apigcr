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
// Disabling: the route calls endConnections BEFORE its own UPDATE and lets a
// throw fail the request (services/mcpOauthTokens.revokeUserGrants says why).
// A password: the route calls setPassword, which IS the write — the hash, the
// version bump and the ending are one transaction (P1a-4c), so a sign-in or a
// step-up checked against the old password can make no new connection after
// it either (approveRequest compares users.password_version). It runs whatever
// `mcp_oauth_enabled` says: a connection made while the setting was on must
// not come back to life when it is turned on again.
'use strict';

/**
 * endConnections(req, userId, reason) → ids ended.
 * reason: 'user_disabled'. Audited (tool mcpOauth) only when something ended.
 */
async function endConnections(req, userId, reason) {
  const tokens = require('../services/mcpOauthTokens');   // lazy require (convention)
  const a = req.auth || {};
  const by = Number.isInteger(a.userId) ? a.userId : null;
  const ids = await tokens.revokeUserGrants(req.db, userId, reason, by);
  await auditEnded(req, userId, reason, ids);
  return ids;
}

/**
 * setPassword(req, userId, hash) → { found, ended } — THE way a route writes a
 * new users.password_hash (P1a-4c): the hash, the cleared reset link, the
 * password_version bump and the end of that person's connections are one
 * transaction (services/mcpOauthTokens.replacePassword). A throw is the
 * route's failure, with the old password still in place. found: false = no
 * such user, nothing written. `hash` is a bcrypt hash, never a password.
 * only: { version } | { resetToken } — what the route's own check rested on,
 * re-tested in the write; found: false then also means "it changed meanwhile".
 */
async function setPassword(req, userId, hash, only = {}) {
  const tokens = require('../services/mcpOauthTokens');   // lazy require (convention)
  const a = req.auth || {};
  const by = Number.isInteger(a.userId) ? a.userId : null;   // null: the public reset link
  const out = await tokens.replacePassword(req.db, userId, hash, by, only);
  await auditEnded(req, userId, 'password_change', out.ended);
  return out;
}

async function auditEnded(req, userId, reason, ids) {
  const a = req.auth || {};
  const by = Number.isInteger(a.userId) ? a.userId : null;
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
}

module.exports = { endConnections, setPassword };
