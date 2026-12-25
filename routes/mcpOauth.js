// routes/mcpOauth.js
//
// MCP OAuth connector — the public half before consent
// (ref/MCP_OAUTH_DESIGN.md §7.1, §7.2, §7.4).
//
//   GET /.well-known/oauth-protected-resource        what /mcp is, and who issues its tokens
//   GET /.well-known/oauth-protected-resource/mcp    the same (the path-suffixed form clients try first)
//   GET /.well-known/oauth-authorization-server      the authorization server's endpoints
//   GET /oauth/authorize                             a client starts a sign-in
//   POST /oauth/token                                a code, or a refresh token, for a new pair
//   POST /oauth/revoke                               a client ends its own connection
//
// DARK unless the setting `mcp_oauth_enabled` is exactly 'su' or '1': an
// absent row, '0' or anything else answers 404 on all six, as though the
// routes did not exist. The setting is read on every request.
//
// Deliberately UNAUTHENTICATED: a client reads the metadata and opens
// /oauth/authorize in the person's browser before anyone has signed in. What
// /oauth/authorize does is small on purpose — it checks WHO is asking and
// stores a pending request; it grants nothing. The grant is made by the
// consent pane inside the shell, under a staff login (P1a-3).
//
// Where it answers: an APP host only (lib/frontDoor.kindOfHost). A landing or
// portal host never reaches these routes (routes/pageLanding.js stops it
// first); an unregistered host is refused here with the same 404. The issuer
// and the resource are built from that verified host, never from the request
// line — a grant is bound to the host it was made on (§4.4).
//
// /oauth/authorize answers in one of three ways, and the order is the
// security property:
//   1. an error PAGE — the client or its return address is not verified.
//      Never a redirect: the address is exactly what has not been checked.
//   2. a redirect back to the VERIFIED return address with `error=…` — the
//      rest of the request is wrong (RFC 6749 §4.1.2.1).
//   3. a redirect into the shell's consent pane carrying the request id.
//
// The checks, the limiter and the audit row all live INSIDE the handlers: a
// named middleware on these routes would have to be taught to lib/routeCatalog,
// which reads an ungated route as public — and public is what these are.
'use strict';

const express = require('express');
const router = express.Router();

const frontDoor = require('../lib/frontDoor');
const { makeLimiter, getClientIp, tenantKey } = require('../lib/rateLimiter');
const publicHosts = require('../lib/publicHosts');
const { auditAdminAction } = require('../lib/auth.superuser');
const clients = require('../lib/mcpOauthClients');
const svc = require('../services/mcpOauthService');
const tokens = require('../services/mcpOauthTokens');

// Per client IP. Authorize is a person's browser, so its ceiling is low; the
// metadata is also read by Claude's servers, which share a few addresses.
const authorizeLimited = makeLimiter(60 * 1000, 10);
const metadataLimited = makeLimiter(60 * 1000, 120);
// Refusals are audited, but a flood of junk must not fill admin_audit_log.
const auditLimited = makeLimiter(60 * 1000, 6);
// Outbound fetches of client documents, for the whole firm (per instance):
// anyone can name any path on an approved host, from any number of addresses.
const fetchLimited = makeLimiter(60 * 1000, 20);

// What a grant can hold TODAY: lib/mcpLevels.js holds the one list (a level is
// listed only once its tools ship, §5). `offline_access` is listed because
// Claude asks for it when it is; a refresh token is issued either way (§7.3),
// never only when it is asked for.
const { LEVELS_SHIPPED } = require('../lib/mcpLevels');

// RFC 6749 §3.3: scope tokens are printable ASCII without space, `"` or `\`.
const SCOPE_RE = /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/;

function baseHeaders(res) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Content-Type-Options', 'nosniff');
}

function notFound(res) {
  return res.status(404).type('text/plain').send('Not Found');
}

/**
 * The verified app host this request arrived on, or null. With the front door
 * 'off', hostOf() hands back a header as sent — `app.example.com/x` would read
 * as the app host once normalized — so the name must already BE its normal
 * form and a plain domain name before it is believed and built into an issuer.
 */
function appHostOf(req) {
  const raw = frontDoor.hostOf(req);
  if (!raw || publicHosts.normalize(raw) !== raw || !clients.isHostname(raw)) return null;
  return frontDoor.kindOfHost(raw) === 'app' ? raw : null;
}

const issuerOf = (host) => `https://${host}`;
const resourceOf = (host) => `https://${host}/mcp`;

// ── metadata ────────────────────────────────────────────────────────────────

async function metadataGate(req, res) {
  baseHeaders(res);
  const host = appHostOf(req);
  if (!host) { notFound(res); return null; }
  // The setting first: while off, the answer is 404 and only ever 404.
  if ((await svc.readMode(req.db)) === 'off') { notFound(res); return null; }
  if (metadataLimited(getClientIp(req))) { res.status(429).type('text/plain').send('Too Many Requests'); return null; }
  return host;
}

async function protectedResource(req, res, next) {
  try {
    const host = await metadataGate(req, res);
    if (!host) return;
    res.json({
      resource: resourceOf(host),
      authorization_servers: [issuerOf(host)],
      scopes_supported: LEVELS_SHIPPED.slice(),
      bearer_methods_supported: ['header'],
    });
  } catch (err) { next(err); }
}

router.get('/.well-known/oauth-protected-resource', protectedResource);
router.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

router.get('/.well-known/oauth-authorization-server', async (req, res, next) => {
  try {
    const host = await metadataGate(req, res);
    if (!host) return;
    const issuer = issuerOf(host);
    res.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: [...LEVELS_SHIPPED, 'offline_access'],
      // No registration_endpoint, on purpose (§7.4).
    });
  } catch (err) { next(err); }
});

// ── /oauth/authorize ────────────────────────────────────────────────────────

function htmlEscape(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * The error page. `lines` are plain sentences; `shown` is one value printed
 * in a box (the address that failed). Everything is escaped here — callers
 * pass raw text, including text taken from the request.
 */
function errorPage(res, status, { failed, shown, fix }) {
  res.status(status);
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Connection not started</title>
<style>
body{margin:0;padding:32px 16px;background:#f0f4ff;font-family:'Segoe UI',Arial,sans-serif;color:#111827}
main{max-width:560px;margin:0 auto;background:#fff;border-radius:10px;padding:28px 28px 24px;box-shadow:0 2px 12px rgba(0,0,0,.1)}
h1{font-size:20px;margin:0 0 14px}
p{font-size:15px;line-height:1.5;margin:0 0 12px}
code{display:block;font-size:13px;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:6px;padding:10px 12px;margin:0 0 12px;overflow-wrap:anywhere;word-break:break-all}
small{color:#6b7280;font-size:13px}
</style>
</head>
<body>
<main>
<h1>This connection was not started</h1>
<p>${htmlEscape(failed)}</p>${shown ? `
<code>${htmlEscape(shown)}</code>` : ''}${fix ? `
<p>${htmlEscape(fix)}</p>` : ''}
<p><small>Nothing was connected and nothing was changed. You can close this window.</small></p>
</main>
</body>
</html>`);
}

// reason code (lib/mcpOauthClients) → the sentence on the page
const DOCUMENT_WHY = Object.freeze({
  document_host_unreachable_or_private: 'The client\'s metadata document could not be reached at a public address.',
  document_timeout: 'The client\'s metadata document did not answer in time.',
  document_fetch_failed: 'The client\'s metadata document could not be fetched.',
  document_redirected: 'The client\'s metadata document answered with a redirect, which is not followed.',
  document_too_large: 'The client\'s metadata document is too large.',
  document_not_json: 'The client\'s metadata document is not JSON.',
  document_not_an_object: 'The client\'s metadata document is not a JSON object.',
  document_client_id_mismatch: 'The client\'s metadata document names a different client id than the address it was fetched from.',
  document_redirect_uris: 'The client\'s metadata document lists no usable return addresses.',
  document_fetch_busy: 'Too many AI apps are being checked right now.',
  document_not_a_public_client: 'The client\'s metadata document asks for a sign-in method this server does not offer (only public clients, token_endpoint_auth_method "none").',
});

/** One admin_audit_log row for a refused request — never the state, the challenge or the whole query. */
async function auditRefusal(req, status, details) {
  const ip = getClientIp(req);
  if (auditLimited(ip)) return;
  try {
    await auditAdminAction(req.db, {
      tool: 'mcpOauth',
      userId: null,
      username: null,
      route: '/oauth/authorize',
      method: req.method,
      status,
      ip: String(ip || '').slice(0, 45) || null,   // admin_audit_log.ip_address is varchar(45)
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details,
    });
  } catch (err) {
    console.error('[mcpOauth] audit write failed:', err && err.message);
  }
}

const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);

/** Back to the VERIFIED return address with an OAuth error. */
function redirectError(res, redirectUri, issuer, error, description, state) {
  let u;
  try { u = new URL(redirectUri); } catch (_) {
    // matchRedirect admits only what URL can read; were that ever untrue, a page — not a throw.
    return errorPage(res, 400, { failed: 'The return address in this request cannot be read as an address.', shown: redirectUri });
  }
  u.searchParams.set('error', error);
  if (description) u.searchParams.set('error_description', description);
  if (typeof state === 'string') u.searchParams.set('state', state);
  u.searchParams.set('iss', issuer);
  return res.redirect(302, u.href);
}

router.get('/oauth/authorize', async (req, res, next) => {
  try {
    baseHeaders(res);
    const host = appHostOf(req);
    if (!host) return notFound(res);
    // The setting first: while off, the answer is 404 and only ever 404.
    const cfg = await svc.readConfig(req.db);
    if (cfg.mode === 'off') return notFound(res);
    if (authorizeLimited(getClientIp(req))) {
      return errorPage(res, 429, { failed: 'Too many sign-in attempts from this address in the last minute.', fix: 'Wait a minute, then start the connection again from your AI app.' });
    }

    const q = req.query || {};
    const issuer = issuerOf(host);

    // ── 1. who is asking — failures here are a PAGE ──────────────────────
    const checked = clients.checkClientId(q.client_id, cfg.clientHosts);
    if (!checked.ok) {
      await auditRefusal(req, 'authorize_refused', { reason: checked.reason, client_id: cut(q.client_id, 500), host });
      return errorPage(res, 400, {
        failed: checked.why,
        shown: cut(q.client_id, 600),
        fix: checked.reason === 'client_host_not_approved'
          ? 'If this is an AI app your firm wants to use, a superuser adds its host to the approved client hosts, then you start the connection again.'
          : 'This usually means the AI app cannot connect to this kind of server. Tell your administrator which app you were using.',
      });
    }
    const clientId = q.client_id;

    const redirectUri = q.redirect_uri;
    if (typeof redirectUri !== 'string' || !redirectUri || redirectUri.length > clients.MAX_ID_LEN) {
      await auditRefusal(req, 'authorize_refused', { reason: 'redirect_uri_missing_or_too_long', client_id: clientId, host });
      return errorPage(res, 400, { failed: 'The request names no return address (redirect_uri), or one longer than 500 characters.', fix: 'Tell your administrator which AI app you were using.' });
    }
    if (!clients.matchRedirect(redirectUri, cfg.redirectUris)) {
      await auditRefusal(req, 'authorize_refused', { reason: 'redirect_uri_not_approved', client_id: clientId, redirect_uri: redirectUri, host });
      return errorPage(res, 400, {
        failed: 'This AI app wants to send your sign-in to a return address that is not approved here:',
        shown: redirectUri,
        fix: 'If this is an AI app your firm wants to use, a superuser adds exactly this address to the approved return addresses, then you start the connection again.',
      });
    }

    const client = await svc.resolveClient(req.db, clientId, checked, undefined, () => !fetchLimited(tenantKey(req, 'mcp-oauth-doc')));
    if (!client.ok) {
      await auditRefusal(req, 'authorize_refused', { reason: client.reason, client_id: clientId, host });
      return errorPage(res, 400, {
        failed: DOCUMENT_WHY[client.reason] || 'The client\'s metadata document could not be used.',
        shown: clientId,
        fix: 'Try again in a few minutes. If it keeps happening, tell your administrator which AI app you were using.',
      });
    }
    if (!clients.matchRedirect(redirectUri, client.redirectUris)) {
      await auditRefusal(req, 'authorize_refused', { reason: 'redirect_uri_not_in_document', client_id: clientId, redirect_uri: redirectUri, host });
      return errorPage(res, 400, {
        failed: 'The return address in this request is not one the client lists in its own metadata document:',
        shown: redirectUri,
        fix: 'Do not continue: the request did not come from the app it claims to be. Tell your administrator.',
      });
    }

    // ── 2. the rest — the client is verified, so errors go back to it ─────
    const state = q.state;
    if (state !== undefined && (typeof state !== 'string' || state.length > svc.LIMITS.state)) {
      await auditRefusal(req, 'authorize_error', { reason: 'state', client_id: clientId, host });
      return redirectError(res, redirectUri, issuer, 'invalid_request', 'state must be one value of at most 2048 characters');
    }
    const fail = async (error, description, reason) => {
      await auditRefusal(req, 'authorize_error', { reason, client_id: clientId, host });
      return redirectError(res, redirectUri, issuer, error, description, state);
    };

    if (q.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code', 'response_type');
    if (q.code_challenge_method !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256', 'code_challenge_method');
    if (typeof q.code_challenge !== 'string' || !svc.CHALLENGE_RE.test(q.code_challenge)) {
      return fail('invalid_request', 'code_challenge must be the 43-character base64url SHA-256 of the verifier', 'code_challenge');
    }
    // Exact: the resource is this host's /mcp, as the metadata says it.
    if (q.resource !== resourceOf(host)) {
      return fail('invalid_target', `resource must be ${resourceOf(host)}`, 'resource');
    }
    let scope = '';
    if (q.scope !== undefined) {
      if (typeof q.scope !== 'string' || q.scope.length > svc.LIMITS.scope || (q.scope !== '' && !SCOPE_RE.test(q.scope))) {
        return fail('invalid_scope', 'scope must be space-separated names, at most 255 characters', 'scope');
      }
      scope = q.scope;
    }

    // ── 3. pending request → the consent pane in the shell ────────────────
    const id = await svc.createAuthRequest(req.db, {
      mcpClientId: client.id,
      redirectUri,
      codeChallenge: q.code_challenge,
      resource: q.resource,
      scope,
      state: state === undefined ? null : state,
      host,
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'],
    });
    // Relative: the consent must happen on the host the request arrived on.
    return res.redirect(302, `/?open=tabPanel~mcpConnect~req-${id}`);
  } catch (err) { next(err); }
});

// ── /oauth/token, /oauth/revoke ─────────────────────────────────────────────
//
// Public clients: there is no client secret, so `client_id` only says which
// client the token must belong to. Form-encoded, as RFC 6749 has it (the
// global express.urlencoded parser; `extended` means a repeated field arrives
// as an array — every field is required to be ONE string).
//
// Limits (§7.3): every request is counted per client address AND client id
// together — never per client id alone (Claude's is public and shared: junk
// against it would stop everyone's refresh), never per address alone (Claude's
// hosted calls share a few). A grant, once known, has its own allowance.
const tokenLimited = makeLimiter(60 * 1000, 300);
const grantLimited = makeLimiter(60 * 1000, 30);

// service reason → what the client is told. Everything about a code or a
// token that is not good is `invalid_grant` (Claude re-runs sign-in on it).
const TOKEN_ERRORS = Object.freeze({
  slow_down: [429, 'slow_down', 'too many token requests for this connection; wait a minute'],
});

function oauthError(res, status, error, description) {
  return res.status(status).json({ error, error_description: description });
}

/** Shared front of both routes. → { host, body, clientId } | null (answered) */
async function tokenGate(req, res) {
  baseHeaders(res);
  res.set('Pragma', 'no-cache');
  const host = appHostOf(req);
  if (!host) { notFound(res); return null; }
  const cfg = await svc.readConfig(req.db);
  if (cfg.mode === 'off') { notFound(res); return null; }
  if (!req.is('application/x-www-form-urlencoded')) { oauthError(res, 400, 'invalid_request', 'the body must be application/x-www-form-urlencoded'); return null; }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const clientId = body.client_id;
  if (typeof clientId !== 'string' || !clientId || clientId.length > clients.MAX_ID_LEN) { oauthError(res, 400, 'invalid_request', 'client_id is required'); return null; }
  // Counted per address and client HOST, never per client id: any path on an
  // approved host passes the id check, so a bucket per id would hand a fresh
  // allowance to whoever invents one. Ids on no approved host share one.
  const checked = clients.checkClientId(clientId, cfg.clientHosts);
  const slot = `${getClientIp(req)}|${checked.ok ? checked.host : 'unknown'}`;
  if (tokenLimited(tenantKey(req, slot))) { oauthError(res, 429, 'slow_down', 'too many token requests; wait a minute'); return null; }
  return { host, body, clientId };
}

async function auditToken(req, status, details) {
  const ip = getClientIp(req);
  if (auditLimited(ip)) return;
  try {
    await auditAdminAction(req.db, {
      tool: 'mcpOauth', userId: null, username: null, route: req.path, method: req.method, status,
      ip: String(ip || '').slice(0, 45) || null,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      details,
    });
  } catch (err) {
    console.error('[mcpOauth] audit write failed:', err && err.message);
  }
}

router.post('/oauth/token', async (req, res, next) => {
  try {
    const gate = await tokenGate(req, res);
    if (!gate) return;
    const { host, body, clientId } = gate;
    const one = (k) => (typeof body[k] === 'string' && body[k] ? body[k] : null);

    // Optional; when sent it must be this host's /mcp, and the grant's own (checked in the service).
    let resource;
    if (body.resource !== undefined) {
      if (body.resource !== resourceOf(host)) return oauthError(res, 400, 'invalid_target', `resource must be ${resourceOf(host)}`);
      resource = body.resource;
    }
    const limitGrant = (grantId) => grantLimited(tenantKey(req, `mcp-grant-${grantId}`));

    let out;
    if (body.grant_type === 'authorization_code') {
      const code = one('code'); const redirectUri = one('redirect_uri'); const codeVerifier = one('code_verifier');
      if (!code || !redirectUri || !codeVerifier) return oauthError(res, 400, 'invalid_request', 'code, redirect_uri and code_verifier are required, once each');
      out = await tokens.exchangeCode(req.db, { code, clientId, host, redirectUri, codeVerifier, resource, limitGrant });
    } else if (body.grant_type === 'refresh_token') {
      const refreshToken = one('refresh_token');
      if (!refreshToken) return oauthError(res, 400, 'invalid_request', 'refresh_token is required, once');
      out = await tokens.refresh(req.db, { refreshToken, clientId, host, resource, limitGrant });
    } else {
      if (typeof body.grant_type !== 'string' || !body.grant_type) return oauthError(res, 400, 'invalid_request', 'grant_type is required, once');
      return oauthError(res, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
    }

    if (out.ok) return res.status(200).json(out.body);
    // The reason is for the audit row; the client learns only the OAuth error.
    await auditToken(req, out.revoked ? 'token_refused_grant_revoked' : 'token_refused', {
      reason: out.reason, grant_type: body.grant_type, client_id: clientId, grant_id: out.grantId || null, host,
    });
    const e = TOKEN_ERRORS[out.reason];
    if (e) return oauthError(res, e[0], e[1], e[2]);
    return oauthError(res, 400, 'invalid_grant', 'the code or token is not valid; start the connection again');
  } catch (err) { next(err); }
});

router.post('/oauth/revoke', async (req, res, next) => {
  try {
    const gate = await tokenGate(req, res);
    if (!gate) return;
    const { body, clientId, host } = gate;
    if (typeof body.token !== 'string' || !body.token) return oauthError(res, 400, 'invalid_request', 'token is required, once');
    const out = await tokens.revokeByToken(req.db, { token: body.token, clientId });
    if (out.revoked) await auditToken(req, 'grant_revoked_by_client', { grant_id: out.grantId, client_id: clientId, host });
    // RFC 7009 §2.2: 200 whether or not the token was known.
    return res.status(200).json({});
  } catch (err) { next(err); }
});

module.exports = router;
// Shared with the consent routes (routes/api.mcpOauthConsent.js).
module.exports.appHostOf = appHostOf;
module.exports.LEVELS_SHIPPED = LEVELS_SHIPPED;
module.exports._test = { LEVELS_SHIPPED, SCOPE_RE, htmlEscape, DOCUMENT_WHY };
