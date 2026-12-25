// lib/internal_functions/mcpOauth.js
//
// MCP OAuth internal functions — ref/MCP_OAUTH_DESIGN.md §12.
//
//   mcp_oauth_sweep — P1a-4. The daily cleanup of dead token rows, driven by
//                     the recurring job "MCP OAuth Sweep"
//                     (scripts/mcpOauthP1a4Migrate.js). Internal plumbing.
//                     P1c-3b: the same run then sends the week-before email
//                     of a connection's developer level (warnDevExpiry).
//
// All logic lives in services/mcpOauthSweep.js; this file is the registry
// adapter only.

const fns = {};

fns.mcp_oauth_sweep = async (_params, db) => {
  const { sweep, warnDevExpiry } = require('../../services/mcpOauthSweep'); // lazy require (convention)
  const output = await sweep(db);   // a failure throws: the job fails and alerts
  Object.assign(output, await warnDevExpiry(db));   // after the cleanup, so a mail problem never keeps dead rows
  if (Object.values(output).some(Boolean)) console.log(`[MCP OAUTH SWEEP] ${JSON.stringify(output)}`);
  return { success: true, output };
};

fns.mcp_oauth_sweep.__meta = {
  category: 'system',
  uiHidden: true,   // internal plumbing — driven by the "MCP OAuth Sweep" recurring job
  description:
    'Internal: deletes dead AI-connector token rows (expired access tokens and unused codes, the tokens of ' +
    'connections ended over 30 days ago, declined sign-in requests) and clears token ciphertext past its ' +
    '60-second use. Never deletes a spent code or refresh token of a live connection. The same run emails the ' +
    'holder of a developer level that ends within a week, once for each end date.',
  params: [],
};

module.exports = fns;
