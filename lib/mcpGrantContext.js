// lib/mcpGrantContext.js
//
// MCP OAuth P1b-3 — "this request is a connected AI app's", carried for the
// length of the request (ref/MCP_OAUTH_DESIGN.md §4.2, §12 P1b-3).
//
// A grant token acts without the superuser role: the staff gates take `su`
// off its roles (lib/mcpGrantRule.js). That reaches every check that reads
// req.auth. It does not reach the checks that read the role from the users
// ROW by user id — services/mailboxService.isSuperuser and everything that
// calls it (mail, phone lines, the comms archive) — and those are called with
// (db, userId), several layers below any request object.
//
// So the gates run the rest of a grant request inside this context (an
// AsyncLocalStorage, the mechanism of lib/tenant.js), and the row check asks
// it: under a grant, the row's `su` counts for nothing. One place decides,
// whatever calls it. Where a caller does hold req.auth (commsArchiveAdmin),
// it also looks at auth.mcpGrant itself — a second, independent signal, in
// case a context is ever lost across a callback.
//
// What loses it: a continuation that is not a promise or a timer of this
// request — a callback-style mysql2 call (`pool.query(sql, cb)`; the app uses
// `pool.promise()` everywhere, which keeps it), an EventEmitter listener
// registered before the request, a queue drained by another request. Code
// reached from a grant's request must not decide by the users row from inside
// one of those; tests/mcpGrantContext.test.js checks the context at the
// handler of every read a grant can reach.
'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();

/** Run `fn` (the rest of the request) as a grant's. `grant` is `{ id, levels }`. */
function run(grant, fn) {
  if (!grant || typeof grant !== 'object') throw new TypeError('mcpGrantContext.run: a grant is required');
  return als.run(grant, fn);
}

/** The grant this code is running under, or null. */
function current() {
  return als.getStore() || null;
}

/** Is this code running for a connected AI app — by the context, or by the req.auth it was handed? */
function underGrant(auth) {
  return !!als.getStore() || !!(auth && auth.mcpGrant);
}

module.exports = { run, current, underGrant };
