// lib/mcpGrantRule.js
//
// MCP OAuth P1b-2 — what a connected AI app's grant may call
// (ref/MCP_OAUTH_DESIGN.md §4.3, §12 P1b-2).
//
// ONE rule, two callers: the /mcp tool layer asks it before it sends a call
// over loopback, and both staff gates (lib/auth.jwtOrApiKey.js,
// lib/auth.requireAuth.js) ask it again when the token they verified carries
// the grant claim. The second ask is the one that counts — a tool that forgot
// the first, or a token that reached a route some other way, is still judged.
//
// A grant token is any signed staff token that carries the `mcp_grant` claim
// AT ALL. Malformed, it opens nothing (fail closed, as View-as tokens are in
// lib/auth.impersonation.js). ONE thing mints one: lib/mcpInternalToken.js, for
// a connection's own loopback read (120 seconds, never handed out).
//
// Whatever its levels, a grant never reaches: a superuser route; a route
// lib/caseySensitivity rates tier 2 or 3; anything on the never-lists
// (passwords, View-as, Casey's own routes, key minting, credentials, the
// connector's own routes — a grant never consents, widens or approves); a
// route that is not a staff route, or takes an upload; a path no route
// answers. Then a GET needs `read` and must be one Casey may run by itself;
// any other method needs `write` AND a place on WRITE_ALLOW (P3), and is never
// a DELETE. Whether the FIRM has switched changes on (the setting
// mcp_write_enabled) is not asked here: this function reads no database. The
// /mcp gate asks it on every request (services/mcpOauthTokens.resolveAccess)
// and leaves `write` out of the levels while it is off or cannot be read, so
// the levels this rule is handed — by the tool and, in the internal token's
// claim, by the staff gates — hold `write` only while it is on.
'use strict';

const LEVELS = Object.freeze(['read', 'write', 'send', 'dev']);
const CLAIM = 'mcp_grant';

// `METHOD /registered/path` of the writes a grant holding `write` may make (P3), ONE ROUTE PER LINE so a
// change reads as one line in a diff. Where it comes from (Fred, 2026-12-28): the lines of ORDINARY in
// lib/codeRunOrdinary.js — routes that were read one by one and found to stay inside YisraCase — that are
// not a DELETE and that every refusal above the list in grantMayCall lets through (a staff route, no
// upload, tier 0 or 1, proposable, not the connector's own), LESS the lines left out, each named
// with its reason in tests/mcpWriteAllow.test.js (RULED_OUT): a POST that only reads or previews, a test
// or run of an automation or of code sent in the request, a stop of a running workflow or sequence, a
// route that takes firm.settings, automations.manage or system.settings, a delete made by another method,
// a change recorded in a name the request supplies, a standing choice that acts outside the app (Fred's
// rulings, 2026-12-28), and a new tag on the firm's shared list, which nothing takes off again (migadu-native T2's own
// call on the same reasoning, not a ruling of Fred's). It is written out, never computed: a route added
// to ORDINARY opens nothing here until its line is added, and that test fails on any difference from the
// derivation, in either direction. No superuser route, no delete, no send, no automation, setting, user,
// key or stored login is on it; those are changed by a person (a filed snippet).
const WRITE_ALLOW = Object.freeze([
  'POST /api/comms-archive/media/:id/restrict',
  'PUT /api/comms-eval/items/:id/review/:stage',
  'POST /api/feature-requests/:id/vote',
  'POST /api/followups/:id(\\d+)/done',
  'POST /api/followups/:id(\\d+)/not-needed',
  'POST /api/followups/:id(\\d+)/restore',
  'POST /api/followups/:id(\\d+)/snooze',
  'POST /api/log',
  'PUT /api/log/:id/about',
  'POST /api/mail/messages/:id/case-link',
  'POST /api/mail/messages/:id/read',
  'POST /api/mail/messages/:id/tags',
  'POST /api/mail/read',
  'POST /api/mail/views',
  'PATCH /api/mail/views/:id',
  'POST /api/phone-lines/:id/conversations/:party/read',
  'POST /api/phone-lines/:id/conversations/:party/tags',
  'POST /api/phone-lines/:id/read',
  'POST /api/phone-lines/all/conversations/:party/read',
  'POST /api/phone-lines/all/read',
  'POST /api/videos/views/:viewId/exclude',
  'POST /api/videos/views/:viewId/restore',
  'POST /api/appts/:id/attended',
  'PATCH /api/assets/:id',
  'PATCH /api/cases/:id/docket',
  'POST /api/contact-addresses',
  'PATCH /api/contact-addresses/:id',
  'POST /api/contact-relations',
  'PATCH /api/contact-relations/:id',
  'POST /api/contacts/:id/booking-link',
  'POST /api/contacts/:id/roles',
  'PATCH /api/contacts/:id/roles/:roleRowId',
  'POST /api/court-review/dismiss',
  'POST /api/documents/:id/links',
  'POST /api/documents/relink/dismiss',
  'PATCH /api/events/:id(\\d+)/complete',
  'POST /api/forms/draft',
  'PATCH /api/forms/submissions/:id/link',
  'POST /api/forms/submit',
  'POST /api/leads/channel',
  'POST /api/tasks',
  'PATCH /api/tasks/:id(\\d+)',
  'PATCH /api/tasks/:id(\\d+)/complete',
  'PATCH /api/tasks/:id(\\d+)/reopen',
  'PATCH /api/tasks/:id(\\d+)/transfer',
]);

// The connector's own surface, named here as well as in caseySensitivity's
// never-list: this rule must not open it if that list is ever edited.
const OWN_ROUTES = Object.freeze([/^\/oauth(\/|$)/i, /^\/api\/mcp-oauth(\/|$)/i, /^\/mcp(\/|$)/i, /^\/\.well-known(\/|$)/i]);

// Reads Casey may run inside the app that a CONNECTION may not: the answer is a link that works without
// a login and outlives the connection (a Dropbox temporary link, about four hours); or the read leaves a
// mark as the person's own act (the evaluation transcript stamps "seen by the reviewer"). Registered paths.
const GRANT_NEVER_GET = Object.freeze(['/api/documents/:id/view', '/api/comms-eval/items/:id/transcript']);

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

const no = (reason) => ({ ok: false, reason });

/**
 * grantMayCall(levels, method, path, catalog) → { ok, reason, row? }
 *   levels   the grant's LIVE levels (an array of LEVELS)
 *   method   the HTTP method; HEAD is judged as the GET it is served by
 *   path     the full request path; a query string is ignored
 *   catalog  lib/routeCatalog's catalog of the app that will serve the call
 * Never throws: anything it cannot judge is refused.
 */
function grantMayCall(levels, method, path, catalog) {
  try {
    if (!Array.isArray(levels) || !levels.every((l) => typeof l === 'string' && LEVELS.includes(l))) return no('the connection\'s levels could not be read');
    let m = typeof method === 'string' ? method.toUpperCase() : '';
    if (!METHODS.has(m)) return no('method not allowed for a connection');
    if (m === 'HEAD') m = 'GET';
    if (typeof path !== 'string' || path[0] !== '/') return no('no such route');
    const q = path.indexOf('?');
    const p = q === -1 ? path : path.slice(0, q);
    if (OWN_ROUTES.some((re) => re.test(p))) return no('the connector\'s own routes are closed to a connection');
    if (!catalog || !Array.isArray(catalog.rows)) return no('the route list is not available');
    // lazy: lib/routeCatalog requires the staff gates at load, and they require this file
    const row = require('./routeCatalog').findRoute(catalog, m, p);
    if (!row) return no('no such route');
    if (row.method === '_ALL') return no('this route is closed to a connection');
    if (row.authClass === 'su') return no('superuser routes are closed to a connection');
    if (row.authClass !== 'staff' && row.authClass !== 'staff:can') return no('this route is closed to a connection');
    if (row.multipart) return no('uploads are closed to a connection');
    if (!(row.tier === 0 || row.tier === 1)) return no('this action needs approval inside YisraCase');
    if (row.proposable !== true) return no('this route is closed to a connection');
    if (m === 'GET') {
      if (row.tier !== 0 || row.autoGet !== true) return no('this route is closed to a connection');
      if (GRANT_NEVER_GET.includes(row.path)) return no('this route is closed to a connection');
      if (!levels.includes('read')) return no('this connection was not given the read level');
      return { ok: true, reason: 'read', row };
    }
    if (m === 'DELETE') return no('deletes are closed to a connection');
    if (!WRITE_ALLOW.includes(`${row.method} ${row.path}`)) return no('this change is not open to a connection');
    if (!levels.includes('write')) return no('this connection was not given the write level');
    return { ok: true, reason: 'write', row };
  } catch (_) {
    return no('the call could not be judged');
  }
}

// ── the claim on a staff token ────────────────────────────────────────────────

/** Does this verified payload carry the grant claim — in any shape? */
function isGrantPayload(payload) {
  return !!payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, CLAIM);
}

/** `{ id, levels }` of a well-formed claim, else null. */
function grantFromPayload(payload) {
  if (!isGrantPayload(payload)) return null;
  const c = payload[CLAIM];
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  if (!Number.isSafeInteger(c.id) || c.id < 1) return null;
  if (!Array.isArray(c.levels) || c.levels.length > LEVELS.length) return null;
  if (!c.levels.every((l) => typeof l === 'string' && LEVELS.includes(l))) return null;
  return { id: c.id, levels: Object.freeze([...new Set(c.levels)]) };
}

/** jwt_api_audit_log identity of a grant token: the person, and which connection acted. */
function grantAuditIdentity(payload) {
  const target = (payload && (payload.username || payload.sub)) || null;
  const g = grantFromPayload(payload);
  return { authType: 'jwt_mcp', username: `${target} [grant#${g ? g.id : '?'}]` };
}

/**
 * The staff gates' question, asked of every verified staff token before the
 * request goes on.
 *   null               the token carries no grant claim: the caller carries on as before
 *   { refused: true }  a grant token the rule refuses: the 403 is already sent
 *   { grant }          a grant token that may make this call: `{ id, levels }` for req.auth
 */
function judgeGrantToken(req, res, payload, logAttempt) {
  if (!isGrantPayload(payload)) return null;
  const grant = grantFromPayload(payload);
  let verdict;
  if (!grant) verdict = no('the connection could not be read');
  // a grant token is never also a View-as token: nothing mints one, so nothing accepts one
  else if (payload.view_as !== undefined || payload.act !== undefined) verdict = no('the connection could not be read');
  // The only sender of a grant token is this process (lib/mcpInternalToken.js, over loopback): judged by the
  // socket's own address, never a forwarded one. A token that got out is worth nothing from outside.
  else if (!require('./frontDoor').isLoopback(req)) verdict = no('a connection\'s token is used only inside the app');   // lazy: load order
  else {
    let catalog = null;
    try { catalog = require('./routeCatalog').catalogFor(req.app); } catch (_) { catalog = null; }
    // The path Express is dispatching on right now — the mount prefix plus the path inside it — not
    // originalUrl: a middleware may have re-pointed req.url since (routes/pageLanding.js does, for a
    // pinned page), and the rule must judge the route that will answer.
    const dispatched = typeof req.path === 'string' ? `${req.baseUrl || ''}${req.path}` : null;
    verdict = grantMayCall(grant.levels, req.method, dispatched, catalog);
  }
  if (verdict.ok === true) return { grant };
  if (typeof logAttempt === 'function') {
    const who = grantAuditIdentity(payload);
    logAttempt(req, who.authType, who.username, 'forbidden_mcp_grant');
  }
  res.status(403).json({ error: `This connection may not do that: ${verdict.reason}.`, code: 'mcp_grant_refused' });
  return { refused: true };
}

/** The roles a grant token acts with: the token's, never `su` (§4.2). */
function grantRoles(roles) {
  return (Array.isArray(roles) ? roles : []).filter((r) => r !== 'su');
}

module.exports = {
  grantMayCall, isGrantPayload, grantFromPayload, grantAuditIdentity, judgeGrantToken, grantRoles,
  LEVELS, CLAIM, WRITE_ALLOW, OWN_ROUTES, GRANT_NEVER_GET,
};
