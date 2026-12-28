// lib/credentialInjection.js
//
// Shared HTTP credential injection for outbound requests. Used by:
//   - services/hookService.js    — YisraHook HTTP targets
//   - lib/sequenceEngine.js      — sequence 'webhook' step type
//   - lib/webhookExecutor.js     — workflow webhook step + scheduled-job webhook
//
// Slice 2 added oauth2 support. The synchronous buildAuthHeaders() can't
// handle oauth2 (which may need a DB round-trip to refresh tokens), so the
// dispatcher path differs:
//   - internal / bearer / api_key / basic — synchronous, via buildAuthHeaders.
//   - oauth2                              — async, via buildHeadersForCredential
//                                           which calls oauthService.getValidAccessToken().
//
// Call sites all use buildHeadersForCredential(db, credentialId, url) — that
// contract is unchanged. buildAuthHeaders is kept exported for backward
// compat (any direct callers remain on the sync path), but it returns {} +
// warns if handed an oauth2 credential.
//
// URL-scope check (allowed_urls / APP_URL host equality for internal) was
// previously inline in buildAuthHeaders; Slice 2 hoisted it into checkUrlScope
// so oauth2 inherits the same enforcement without duplication.

// ─────────────────────────────────────────────────────────────
// Internal-credential URL-scope check
//
// See prior commit for the full rationale on fail-closed behavior for
// 'internal' type and the bypass-defeating URL parser comparison.
// ─────────────────────────────────────────────────────────────

/**
 * Check if `targetUrl` resolves to the same origin as APP_URL.
 *
 * Rules:
 *   - protocol must match (http vs https)
 *   - hostname must match exactly
 *   - port must match exactly (a default port equals no port)
 *   - no username or password
 *   - path is NOT considered
 *
 * Returns false on any parse failure or env misconfiguration.
 */
function targetMatchesAppUrl(targetUrl) {
  // app_url setting → APP_URL env (deferred require — circular-dep safety).
  const appUrl = require('./firmConfig').cfg('app_url');
  if (!appUrl || typeof appUrl !== 'string') return false;
  if (!targetUrl || typeof targetUrl !== 'string') return false;

  let target, app;
  try { target = new URL(targetUrl); } catch { return false; }
  try { app    = new URL(appUrl);    } catch { return false; }

  if (target.protocol !== app.protocol) return false;
  if (target.hostname !== app.hostname) return false;
  // Exact port, both ways (the parser gives '' for a scheme's default port):
  // another port on the app's host is another service.
  if (target.port !== app.port) return false;
  if (target.username || target.password) return false;

  return true;
}

function parseAllowedUrls(credential) {
  return typeof credential.allowed_urls === 'string'
    ? JSON.parse(credential.allowed_urls)
    : credential.allowed_urls;
}

// ─────────────────────────────────────────────────────────────
// allowed_urls matching — exact, on PARSED urls (automation credential
// security S1, 2026-12-24).
//
// A pattern is `scheme://host[:port]/path` with at most ONE `*`, as its last
// character: `https://api.example.com/v1/*` allows every path under /v1/,
// `https://app.example.com/api/appts/cancel` allows that path only (any
// query). Nothing else is a wildcard — the host is never one. The old matcher
// built a regex in which only `*` was translated, so `.` matched any character
// (`https://api.migadu.com/v1/*` also matched `https://apixmigadu.com/v1/a`,
// a host anyone can register, which would then have been SENT the auth header).
//
// A url is allowed when the WHATWG parser — the one fetch() uses on the same
// string — gives the pattern's scheme, host and port exactly, and a path equal
// to the pattern's (or under its prefix). Refused before that: userinfo
// (`https://allowed@evil/`), a backslash, whitespace or a control character,
// and any dot-segment, plain or percent-encoded, an encoded slash included
// (`/v1/%2e%2e/x`, `/v1/..%2f..%2fx`) — the parser folds some of those away and
// a server that decodes later folds the rest, so what was checked would not be
// what is served.
//
// No regex here is built from a pattern or from the url, and each one that
// reads the url is a single linear pass.
// ─────────────────────────────────────────────────────────────

const PATTERN_SCHEMES = new Set(['http:', 'https:']);

/**
 * Parse one allowed_urls entry.
 * @returns {{ok:true, protocol:string, host:string, path:string, prefix:boolean}
 *          | {ok:false, reason:string}}
 */
function parseAllowedPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.length) {
    return { ok: false, reason: 'a pattern must be a non-empty string' };
  }
  if (/[\s\\\u0000-\u001f\u007f]/.test(pattern)) {
    return { ok: false, reason: 'a pattern may not contain a space, a backslash or a control character' };
  }
  const star = pattern.indexOf('*');
  if (star !== -1 && star !== pattern.length - 1) {
    return { ok: false, reason: 'the only wildcard is one * at the very end' };
  }
  const prefix = star !== -1;
  const base = prefix ? pattern.slice(0, -1) : pattern;
  if (base.includes('?') || base.includes('#')) {
    return { ok: false, reason: 'a pattern is scheme://host/path — no query string or fragment' };
  }
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^/]+)(\/.*)$/.exec(base);
  if (!m) {
    return { ok: false, reason: 'a pattern is scheme://host/path — the host must be followed by a /' };
  }
  let u;
  try { u = new URL(base); } catch { return { ok: false, reason: 'not a valid URL' }; }
  if (!PATTERN_SCHEMES.has(u.protocol)) {
    return { ok: false, reason: 'the scheme must be http or https' };
  }
  if (u.username || u.password) {
    return { ok: false, reason: 'a pattern may not carry a username or password' };
  }
  if (hasDotSegment(m[3])) {
    return { ok: false, reason: 'a pattern path may not contain . or .. segments' };
  }
  // The parser must not have changed the path (it would have, for a
  // dot-segment or a character it escapes): what is stored is what is compared.
  if (u.pathname !== m[3]) {
    return { ok: false, reason: 'the path is not in its plain form' };
  }
  return { ok: true, protocol: u.protocol, host: u.host, path: u.pathname, prefix };
}

// True when any path segment is `.` or `..` once percent-decoding is undone —
// an encoded slash or backslash counts as a separator. A path that will not
// decode is treated as carrying one (refused).
function hasDotSegment(rawPath) {
  let decoded;
  try { decoded = decodeURIComponent(rawPath); } catch { return true; }
  const segs = decoded.split(/[/\\]/);
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return true;
  }
  return false;
}

/**
 * Parse a request url for scope matching.
 * @returns {{ok:true, protocol:string, host:string, path:string} | {ok:false, reason:string}}
 */
function parseTargetUrl(url) {
  if (typeof url !== 'string' || !url.length) return { ok: false, reason: 'no URL provided' };
  // Scheme, host and path only — up to the first ? or #. A query string may
  // hold anything (a resolved {{placeholder}} with a space in it); it cannot
  // move the host or the path, which is all that is judged here.
  const noQuery = url.split(/[?#]/, 1)[0];
  if (/[\s\\\u0000-\u001f\u007f]/.test(noQuery)) {
    return { ok: false, reason: 'the URL contains a space, a backslash or a control character before its query string' };
  }
  // Written the plain way: http(s)://host. The parser also accepts
  // `https:/host` and `https:host`, where the raw path below cannot be found.
  if (!/^https?:\/\/[^/]/i.test(noQuery)) {
    return { ok: false, reason: 'the URL must start with http:// or https:// and a host' };
  }
  let u;
  try { u = new URL(url); } catch { return { ok: false, reason: 'the URL does not parse' }; }
  if (u.username || u.password) {
    return { ok: false, reason: 'the URL carries a username or password' };
  }
  // The raw path, before the parser folds anything: everything from the first
  // / after the authority.
  const pathAt = noQuery.indexOf('/', noQuery.indexOf('//') + 2);
  const rawPath = pathAt === -1 ? '' : noQuery.slice(pathAt);
  if (hasDotSegment(rawPath) || hasDotSegment(u.pathname)) {
    return { ok: false, reason: 'the URL path contains a . or .. segment' };
  }
  return { ok: true, protocol: u.protocol, host: u.host, path: u.pathname };
}

function matchesAnyPattern(url, patterns) {
  const target = parseTargetUrl(url);
  if (!target.ok) return false;
  return patterns.some((pattern) => {
    const p = parseAllowedPattern(pattern);
    if (!p.ok) return false;            // an entry that is not a pattern allows nothing
    if (target.protocol !== p.protocol) return false;
    if (target.host !== p.host) return false;
    return p.prefix ? target.path.startsWith(p.path) : target.path === p.path;
  });
}

/**
 * Save-time check of an allowed_urls value (routes/api.credentials.js).
 * null / undefined / [] are valid values (what they MEAN is checkUrlScope's).
 * @returns {null | string} null when valid, else the message for a 400
 */
function validateAllowedUrls(value) {
  if (value == null) return null;
  if (!Array.isArray(value)) return 'allowed_urls must be an array of URL patterns, or null';
  for (let i = 0; i < value.length; i++) {
    const p = parseAllowedPattern(value[i]);
    if (!p.ok) {
      const shown = typeof value[i] === 'string' ? value[i].slice(0, 200) : typeof value[i];
      return `allowed_urls entry ${i + 1} (${shown}): ${p.reason}. Example: https://api.example.com/v1/*`;
    }
  }
  return null;
}

/**
 * Centralized URL-scope check shared by the sync (buildAuthHeaders) and
 * async (buildHeadersForCredential — for oauth2) paths.
 *
 * Rules:
 *   - 'internal': fail closed. Enforce allowed_urls if populated; else
 *     require APP_URL host equality. Empty URL → reject.
 *   - 'bearer' / 'api_key' / 'basic' / 'oauth2': the URL must match an
 *     allowed_urls pattern. An EMPTY or missing list allows nothing (S1,
 *     2026-12-24 — it used to allow every URL, so the secret of a credential
 *     nobody had scoped could be sent to any host a step named).
 *
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
function checkUrlScope(credential, url) {
  const allowedUrls = parseAllowedUrls(credential);

  if (credential.type === 'internal') {
    if (typeof url !== 'string' || !url.length) {
      return { ok: false, reason: 'no URL provided' };
    }
    if (Array.isArray(allowedUrls) && allowedUrls.length) {
      return matchesAnyPattern(url, allowedUrls)
        ? { ok: true }
        : { ok: false, reason: `not in allowed_urls for ${url}` };
    }
    const appUrl = require('./firmConfig').cfg('app_url');
    if (!appUrl) {
      return { ok: false, reason: `app_url setting / APP_URL env not set, cannot verify ${url} is self-targeted` };
    }
    return targetMatchesAppUrl(url)
      ? { ok: true }
      : { ok: false, reason: `${url} does not match app_url (${appUrl})` };
  }

  // Non-internal types: fail closed. No list, no use.
  if (!Array.isArray(allowedUrls) || !allowedUrls.length) {
    return { ok: false, reason: 'the credential has no allowed URLs — add the hosts it may be sent to (Connections)' };
  }
  if (typeof url !== 'string' || !url.length) {
    return { ok: false, reason: 'allowed_urls set but no URL provided' };
  }
  return matchesAnyPattern(url, allowedUrls)
    ? { ok: true }
    : { ok: false, reason: `not allowed for URL ${url}` };
}

// ─────────────────────────────────────────────────────────────
// Sync header builder for non-oauth2 types
// ─────────────────────────────────────────────────────────────

/**
 * Build HTTP auth headers from a credentials table row. Synchronous —
 * does NOT support the oauth2 type (which requires DB access for refresh).
 * For oauth2, callers must use buildHeadersForCredential.
 *
 * @param {object|null} credential — row from credentials table
 * @param {string}      [url]      — destination URL, for allowed_urls check
 * @returns {object} headers, or {} on miss/invalid/out-of-scope/oauth2
 */
function buildAuthHeaders(credential, url) {
  if (!credential) return {};

  // oauth2 cannot be handled synchronously. Return {} + warn rather than
  // throw, so any legacy direct caller degrades gracefully.
  if (credential.type === 'oauth2') {
    console.warn(`[credentialInjection] buildAuthHeaders called for oauth2 credential ${credential.id || '?'} — use buildHeadersForCredential instead`);
    return {};
  }

  const rawConfig = typeof credential.config === 'string'
    ? JSON.parse(credential.config)
    : credential.config;

  // Secret values are encrypted at rest (access-control B4, lib/secretAtRest):
  // this is one of the TWO places they are decrypted (the other: the SU
  // /api/credentials/:id/reveal route). Dual-read — a pre-migration plaintext
  // value passes through. A value that won't decrypt fails closed ({}), like
  // every other miss here.
  let credConfig;
  try {
    const { CREDENTIAL_SECRET_FIELDS, fieldsFor, decryptFields } = require('./secretAtRest');
    credConfig = decryptFields(rawConfig, fieldsFor(CREDENTIAL_SECRET_FIELDS, credential.type));
  } catch (err) {
    console.error(`[credentialInjection] Credential ${credential.id || '?'} secret did not decrypt — ${err.message}`);
    return {};
  }

  const scope = checkUrlScope(credential, url);
  if (!scope.ok) {
    console.warn(`[credentialInjection] Credential ${credential.id || '?'} (type=${credential.type}) rejected — ${scope.reason}`);
    return {};
  }

  // A header is built only from a secret that is THERE. A missing or empty
  // one used to be interpolated ("Bearer undefined", "Basic undefined:undefined")
  // and sent — and the callers that refuse to send without a header count
  // header KEYS, so that request went out. No secret, no header.
  const present = (v) => typeof v === 'string' && v.length > 0;

  if (credential.type === 'internal') {
    // Same source as the verifier (auth.jwtOrApiKey): internal_api_key
    // setting → INTERNAL_API_KEY env. Rotations propagate to both sides.
    const key = require('./firmConfig').cfg('internal_api_key');
    return present(key) ? { 'x-api-key': key } : {};
  }
  if (credential.type === 'bearer') {
    return present(credConfig?.token) ? { 'Authorization': `Bearer ${credConfig.token}` } : {};
  }
  if (credential.type === 'api_key') {
    const header = present(credConfig?.header) ? credConfig.header : 'x-api-key';
    return present(credConfig?.key) ? { [header]: credConfig.key } : {};
  }
  if (credential.type === 'basic') {
    // A username is required; an ABSENT password is the empty one (providers
    // that take a key as the username, with nothing after the colon). A
    // password that is there but is not text (a JSON number) is refused, not
    // replaced by the empty one — that would send the wrong password.
    if (!present(credConfig?.username)) return {};
    if (credConfig.password != null && typeof credConfig.password !== 'string') return {};
    const password = credConfig.password == null ? '' : credConfig.password;
    const b64 = Buffer.from(`${credConfig.username}:${password}`).toString('base64');
    return { 'Authorization': `Basic ${b64}` };
  }

  return {};
}

// ─────────────────────────────────────────────────────────────
// DB load
// ─────────────────────────────────────────────────────────────

/**
 * Load a credential row by ID. Returns null for missing/invalid IDs.
 *
 * Slice 2 added oauth2 columns to the SELECT (access_token, oauth_status,
 * verbose). access_token is left ENCRYPTED — decryption only happens in
 * oauthService when a plaintext value is actually needed, which keeps
 * secrets out of memory longer than necessary.
 *
 * @param {object} db
 * @param {number|string|null|undefined} credentialId
 * @returns {Promise<object|null>}
 */
// A credential marked system_only (credentials.system_only = 1) belongs to one
// built-in integration and is NOT available to anything a person points at a
// credential: webhook steps, HTTP actions and targets, the API Tester. The
// refusal is here, at the loader, and it is the DEFAULT — a caller gets
// such a row only by saying it is the system: { system: true }. So a new
// caller that takes a credential id from a step or a request is refused
// without anyone remembering to refuse it. To every other caller the row
// reads as absent (null), which each already treats as "nothing is sent".
// The one other place a request's auth header comes from is oauthService.getValidAccessToken
// (Zoho Sign calls it directly): it applies the same rule itself.
async function loadCredential(db, credentialId, opts) {
  if (credentialId == null || credentialId === '') return null;
  const n = Number(credentialId);
  if (!Number.isInteger(n) || n <= 0) return null;

  const [[row]] = await db.query(
    `SELECT id, name, type, config, allowed_urls,
            access_token, oauth_status, verbose, system_only
       FROM credentials WHERE id = ?`,
    [n]
  );
  if (!row) return null;
  if (isSystemOnly(row) && !(opts != null && opts.system === true)) {
    console.warn(`[credentialInjection] credential ${row.id} is system-only — refused to a caller that is not its integration`);
    return null;
  }
  return row;
}

// mysql2 returns TINYINT(1) as a number; anything but 0 / '0' / absent is set,
// so an unexpected value refuses rather than allows.
function isSystemOnly(row) {
  const v = row ? row.system_only : null;
  return !(v === undefined || v === null || v === 0 || v === '0' || v === false);
}

// ─────────────────────────────────────────────────────────────
// Async dispatcher — handles all types including oauth2
// ─────────────────────────────────────────────────────────────

/**
 * Convenience: load + build in one call. Handles all credential types
 * including oauth2 (which requires DB access for token refresh).
 *
 * Returns {} on any miss / invalid / out-of-scope / disconnected condition
 * — callers can merge unconditionally without extra null checks.
 *
 * @param {object} db
 * @param {number|null} credentialId
 * @param {string}      [url]      — destination URL, for allowed_urls check
 * @returns {Promise<object>} headers
 */
async function buildHeadersForCredential(db, credentialId, url, opts) {
  // opts: { system: true } — the caller is the built-in integration a
  // system-only credential belongs to (loadCredential above).
  const cred = await loadCredential(db, credentialId, opts);
  if (!cred) return {};

  if (cred.type === 'oauth2') {
    const scope = checkUrlScope(cred, url);
    if (!scope.ok) {
      console.warn(`[credentialInjection] oauth2 credential ${cred.id} rejected — ${scope.reason}`);
      return {};
    }
    if (cred.oauth_status !== 'connected') {
      console.warn(`[credentialInjection] oauth2 credential ${cred.id} status=${cred.oauth_status} — skipping injection`);
      return {};
    }

    // Lazy require to avoid any circular-dep risk (oauthService doesn't
    // import this file today, but matching codebase pattern is cheap
    // insurance — see project memory note on circular deps).
    const oauthService = require('../services/oauthService');
    try {
      const token = await oauthService.getValidAccessToken(db, cred.id, opts);
      return { 'Authorization': `Bearer ${token}` };
    } catch (err) {
      console.warn(`[credentialInjection] oauth2 credential ${cred.id} token fetch failed: ${err.message}`);
      return {};
    }
  }

  return buildAuthHeaders(cred, url);
}

// ─────────────────────────────────────────────────────────────
// Redirects under a credential
//
// fetch() follows redirects, and across origins it drops only Authorization:
// a credential that rides another header (api_key's own header, the internal
// x-api-key) is sent to wherever a 3xx points (measured on node 24,
// 2026-12-24). So a request carrying a credential never auto-follows. A GET is
// followed by hand, one hop at a time, while each next URL is itself inside
// the credential's allowed URLs; anything else — another method, a hop out of
// scope, more than MAX_CREDENTIAL_REDIRECTS — hands the 3xx back to the
// caller, which reports it as the failed response it is.
// ─────────────────────────────────────────────────────────────

const MAX_CREDENTIAL_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * fetch() for a request that carries `credential`'s auth headers.
 * @param {object} credential  — credentials row (type + allowed_urls are read)
 * @param {string} url         — already checked against the credential's scope
 * @param {object} fetchOptions
 * @param {Function} [fetchImpl] — (url, options) => Response, called for every
 *        hop in place of fetch: a caller's own gate per request (the SU API
 *        Tester re-runs its SSRF check on each hop)
 * @returns {Promise<Response>}
 */
async function fetchWithCredential(credential, url, fetchOptions, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const method = String((fetchOptions && fetchOptions.method) || 'GET').toUpperCase();
  let current = url;
  for (let hop = 0; ; hop++) {
    const response = await doFetch(current, { ...fetchOptions, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    if (method !== 'GET' || hop >= MAX_CREDENTIAL_REDIRECTS) return response;
    const location = response.headers && response.headers.get && response.headers.get('location');
    if (!location) return response;
    let next;
    try { next = new URL(location, current).toString(); } catch { return response; }
    if (!checkUrlScope(credential, next).ok) return response;
    current = next;
  }
}

module.exports = {
  targetMatchesAppUrl,
  fetchWithCredential,
  buildAuthHeaders,
  loadCredential,
  isSystemOnly,
  buildHeadersForCredential,
  checkUrlScope,
  parseAllowedPattern,
  validateAllowedUrls,
};