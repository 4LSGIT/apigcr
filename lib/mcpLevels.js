// lib/mcpLevels.js
//
// MCP OAuth — which levels a connection can hold TODAY, and who may hold the
// developer level (ref/MCP_OAUTH_DESIGN.md §5, §12 P1c-3a).
//
// LEVELS_SHIPPED is the ONE list that says a level has shipped. A level is
// listed only once its tools are built, tested and meant to be offered: the
// consent routes, the metadata's scopes, the gate of /mcp and the tool list
// all ask it (isShipped). `dev` is NOT in it: its backend is built (P1c-3a)
// and stays closed until the slice that adds its screen puts it here on
// purpose — tests/mcpDevLevel.test.js pins that it is out.
//
// There is no switch but the source: no setting, no environment variable, no
// setter, nothing a request can reach. Tests that need `dev` shipped replace
// this module's export inside jest's own module registry (jest.spyOn /
// jest.doMock) — which is why every reader calls `levels.isShipped(…)` on the
// module object and never keeps its own copy of the answer.
//
// mayHoldDev(row) is the ONE function that says a person may hold `dev`.
// Today: the fresh users row holds the `su` role — the test of
// superuserOnlyFor(…), which is where that power lives (§5). When it becomes
// a capability a firm grants on the Users page, this function is the edit.
// It is asked on EVERY call (services/mcpOauthTokens.resolveAccess), from the
// row the gate reads then — never from a token, never only at consent.
'use strict';

const LEVELS_SHIPPED = Object.freeze(['read']);
const DEV = 'dev';

/** Has this level shipped? Only an exact name on the list. */
function isShipped(level) {
  return typeof level === 'string' && LEVELS_SHIPPED.includes(level);
}

/**
 * May this person hold the developer level? `row` is a users row read NOW,
 * with `user_auth` and `roles`. A disabled row never may (rowIsSuperuser).
 */
function mayHoldDev(row) {
  return require('./auth.superuser').rowIsSuperuser(row) === true;   // lazy require (convention)
}

module.exports = { LEVELS_SHIPPED, DEV, isShipped, mayHoldDev };
