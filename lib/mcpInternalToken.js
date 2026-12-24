// lib/mcpInternalToken.js
//
// MCP OAuth P1b-5 — the internal staff token of a connected AI app
// (ref/MCP_OAUTH_DESIGN.md §4.2 step 4, §12 P1b-5).
//
// A connection's tool that calls a route does it over loopback, through the
// route's real middleware, AS THE PERSON — and the staff gates take only a
// staff JWT. This mints that JWT, for one call:
//   - the claims a login carries (routes/auth.login.js), for the person the
//     /mcp gate has just read fresh from the users row;
//   - the roles WITHOUT `su`;
//   - `mcp_grant: { id, levels }` — the claim both staff gates look for
//     (lib/mcpGrantRule.judgeGrantToken): with it the token reaches only what
//     the grant rule opens, and its request runs inside lib/mcpGrantContext;
//   - the tenant stamp (lib/tokenTenant), `aud: "staff"`, `ver` as a login's;
//   - a life of 120 seconds (the loopback read it is made for gives up at 20);
//   - good only on a loopback socket (lib/mcpGrantRule.judgeGrantToken).
// No `pwv`: the consent routes refuse a grant token whatever it carries.
//
// It is made in memory and handed to ONE loopback request's Authorization
// header (services/mcp/grantTools.js). It is never returned to the client,
// never stored and never logged. Nothing but a connection's request may ask
// for one: mint() refuses an identity without a grant.
'use strict';

const jwt = require('jsonwebtoken');
const tokenTenant = require('./tokenTenant');
const { LEVELS, grantRoles } = require('./mcpGrantRule');

const LIFE_SECONDS = 120;

/**
 * mint(auth, tenant) → the signed token.
 *   auth    the req.auth lib/auth.mcp.js set for a connection
 *   tenant  the request's registry tenant
 * Throws on anything that is not a connection's identity — never a token without the grant claim.
 */
function mint(auth, tenant) {
  const g = auth && auth.mcpGrant;
  if (!auth || auth.type !== 'jwt' || !g || !Number.isSafeInteger(g.id) || g.id < 1) throw new TypeError('mcpInternalToken.mint: a connection\'s identity is required');
  if (!Number.isInteger(auth.userId) || auth.userId < 1) throw new TypeError('mcpInternalToken.mint: the connection has no user');
  if (!Array.isArray(g.levels) || !g.levels.every((l) => LEVELS.includes(l))) throw new TypeError('mcpInternalToken.mint: the connection\'s levels could not be read');
  if (!String(auth.user_auth || '').startsWith('authorized')) throw new TypeError('mcpInternalToken.mint: the person is not authorized');
  const claim = { id: g.id, levels: g.levels };
  return jwt.sign(
    tokenTenant.stamp({
      sub: auth.userId,
      username: auth.username,
      user_type: auth.user_type,
      user_auth: auth.user_auth,
      aud: 'staff',
      roles: grantRoles(auth.roles),
      ver: parseInt(process.env.JWT_VERSION || 1),
      mcp_grant: claim,
    }, tokenTenant.ofArgument(tenant)),
    process.env.JWT_SECRET,
    { expiresIn: LIFE_SECONDS }
  );
}

module.exports = { mint, LIFE_SECONDS };
