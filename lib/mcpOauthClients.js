// lib/mcpOauthClients.js
//
// MCP OAuth — who may ask for a sign-in (ref/MCP_OAUTH_DESIGN.md §7.4).
//
// A client names itself by the HTTPS URL of its metadata document (its
// `client_id`). It is honoured only when BOTH hold:
//   · the document is fetched from a host on the approved document-host list,
//     says that same `client_id`, and lists the return address presented;
//   · that exact return address is on the approved return-address list.
// There is no dynamic registration: nobody creates a client record here by
// asking for one.
//
// Everything in this file is either pure (the checks) or one outbound GET
// (the document fetch). No database, no settings read — services/
// mcpOauthService.js does those and hands the lists in.
//
// MATCHING IS ON THE STRING, never on a parsed-and-rebuilt URL: a return
// address is compared byte for byte with a list entry. The one relaxation is
// the spec's loopback rule — `http://localhost[:port]/path` and
// `http://127.0.0.1[:port]/path` match the entry written WITHOUT a port,
// because a desktop client listens on a port it picks per session. The port
// is cut out of the string by a pattern that admits nothing else, and what is
// left must again equal an entry exactly.
'use strict';

const { assertSafeHostname } = require('./ssrfGuard');

// What ships approved (design §2.2, read from Anthropic's connector docs and
// from the live document at claude.ai/oauth/claude-code-client-metadata,
// 2026-12-23). A stored list REPLACES these; `[]` approves nothing.
const DEFAULT_REDIRECT_URIS = Object.freeze([
  'https://claude.ai/api/mcp/auth_callback',
  'http://localhost/callback',
  'http://127.0.0.1/callback',
]);
const DEFAULT_CLIENT_HOSTS = Object.freeze(['claude.ai']);

const MAX_ID_LEN = 500;            // mcp_clients.client_id, mcp_auth_requests.redirect_uri
const MAX_LIST = 50;
const MAX_DOC_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const MAX_NAME_LEN = 200;          // mcp_clients.client_name

// Labels joined by MANDATORY dots, every repeat bounded: linear.
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,63}$/;
// The only shape whose port is ignored. Path: no `?`, no `#`, bounded.
const LOOPBACK_RE = /^http:\/\/(localhost|127\.0\.0\.1)(?::\d{1,5})?(\/[^?#\s]{0,400})$/;

function isHostname(s) {
  return typeof s === 'string' && s.length <= 253 && HOSTNAME_RE.test(s);
}

/** The loopback address with its port cut out, or null when it is not one. */
function loopbackWithoutPort(uri) {
  const m = LOOPBACK_RE.exec(uri);
  return m ? `http://${m[1]}${m[2]}` : null;
}

/**
 * May this string sit on a list of return addresses at all?
 * https with no credentials and no fragment, written the way URL itself
 * writes it — or a loopback address WITHOUT a port. → true | reason
 */
function checkRedirectEntry(entry) {
  if (typeof entry !== 'string' || !entry) return 'is not text';
  if (entry.length > MAX_ID_LEN) return `is longer than ${MAX_ID_LEN} characters`;
  let u;
  try { u = new URL(entry); } catch (_) { return 'is not a URL'; }
  if (LOOPBACK_RE.test(entry)) {
    if (loopbackWithoutPort(entry) !== entry) return 'is a loopback address with a port (write it without one: the port is ignored)';
    return u.href === entry ? true : `is not written in its plain form (expected ${u.href})`;
  }
  if (u.protocol !== 'https:') return 'must be https (or http://localhost/… , http://127.0.0.1/…)';
  if (u.username || u.password) return 'carries a user name or password';
  if (u.hash || entry.includes('#')) return 'carries a fragment (#…)';
  if (u.href !== entry) return `is not written in its plain form (expected ${u.href})`;
  return true;
}

/**
 * The list entry a presented return address matches, or null.
 * Exact string first; then the loopback rule.
 */
function matchRedirect(presented, list) {
  if (typeof presented !== 'string' || !presented || presented.length > MAX_ID_LEN) return null;
  if (!Array.isArray(list)) return null;
  // What matches is later handed to `new URL` (the error redirect, the code's
  // delivery): an address URL cannot read — a port above 65535 — matches nothing.
  try { new URL(presented); } catch (_) { return null; }   // eslint-disable-line no-new
  if (list.includes(presented)) return presented;
  const bare = loopbackWithoutPort(presented);
  if (bare && list.includes(bare)) return bare;
  return null;
}

/**
 * Is this client id one we would fetch a document for? → { ok, url } | { ok:false, reason, why }
 * `reason` is a short code for the audit row, `why` the sentence for the page.
 */
function checkClientId(clientId, hosts) {
  if (typeof clientId !== 'string' || !clientId) return { ok: false, reason: 'client_id_missing', why: 'The request names no client (client_id).' };
  if (clientId.length > MAX_ID_LEN) return { ok: false, reason: 'client_id_too_long', why: `The client id is longer than ${MAX_ID_LEN} characters.` };
  let u;
  try { u = new URL(clientId); } catch (_) { u = null; }
  if (!u || u.protocol !== 'https:') {
    return { ok: false, reason: 'client_id_not_https_url', why: 'The client id is not the https address of a client metadata document. This server takes only clients that publish one; it has no registration endpoint.' };
  }
  if (u.username || u.password || u.hash || clientId.includes('#') || u.port || u.pathname === '/' || u.href !== clientId) {
    return { ok: false, reason: 'client_id_shape', why: 'The client id must be a plain https address with a path: no port, no user name, no fragment.' };
  }
  const host = u.hostname.toLowerCase();
  if (!isHostname(host)) return { ok: false, reason: 'client_id_host', why: 'The client id\'s host is not a domain name.' };
  if (!Array.isArray(hosts) || !hosts.includes(host)) {
    return { ok: false, reason: 'client_host_not_approved', host, why: `Client documents are not read from ${host}. A superuser can approve that host.` };
  }
  return { ok: true, url: u, host };
}

/** Control characters out, cut to the column. The name is display-only and shown as unverified. */
function cleanName(v) {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NAME_LEN);
  return s || null;
}

/**
 * A fetched document, checked. → { ok, name, redirectUris } | { ok:false, reason }
 * The document must name the very id it was fetched as — otherwise any page
 * on an approved host could be passed off as some other client.
 */
function checkDocument(doc, clientId) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'document_not_an_object' };
  if (doc.client_id !== clientId) return { ok: false, reason: 'document_client_id_mismatch' };
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_LIST) return { ok: false, reason: 'document_redirect_uris' };
  if (!uris.every((x) => typeof x === 'string' && x && x.length <= MAX_ID_LEN)) return { ok: false, reason: 'document_redirect_uris' };
  // A public client only: there is no client secret or signed assertion here.
  const method = doc.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none') return { ok: false, reason: 'document_not_a_public_client' };
  return { ok: true, name: cleanName(doc.client_name), redirectUris: uris.slice() };
}

/**
 * GET the client's document. https only, the approved host only (the caller
 * checked: pass what checkClientId returned), public addresses only, no
 * redirect followed, 5 s, 64 KB. → { ok, doc } | { ok:false, reason }
 *
 * The DNS answer is screened here and resolved again by fetch (lib/ssrfGuard's
 * TOCTOU note); what bounds that is the approved host list — the name being
 * resolved is one a superuser chose, never one the caller supplied freely.
 */
async function fetchDocument(url, { fetchImpl = fetch, screenHost = assertSafeHostname, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  try {
    await screenHost(url.hostname);
  } catch (_) {
    return { ok: false, reason: 'document_host_unreachable_or_private' };
  }
  let res;
  try {
    res = await fetchImpl(url.href, {
      method: 'GET',
      redirect: 'manual',                         // a redirect is an unscreened, unapproved URL
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const name = err && (err.name || (err.cause && err.cause.name));
    return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'document_timeout' : 'document_fetch_failed' };
  }
  if (res.status !== 200) return { ok: false, reason: res.status >= 300 && res.status < 400 ? 'document_redirected' : `document_http_${res.status}` };

  const declared = parseInt((res.headers && res.headers.get && res.headers.get('content-length')) || '', 10);
  if (Number.isFinite(declared) && declared > MAX_DOC_BYTES) return { ok: false, reason: 'document_too_large' };

  let text;
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_DOC_BYTES) {
          reader.cancel().catch(() => {});
          return { ok: false, reason: 'document_too_large' };
        }
        chunks.push(Buffer.from(value));
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = String(await res.text());
      if (Buffer.byteLength(text) > MAX_DOC_BYTES) return { ok: false, reason: 'document_too_large' };
    }
  } catch (_) {
    return { ok: false, reason: 'document_fetch_failed' };
  }
  let doc;
  try { doc = JSON.parse(text); } catch (_) { return { ok: false, reason: 'document_not_json' }; }
  return { ok: true, doc };
}

/**
 * A stored list setting → the list in force.
 * Absent or blank = the defaults. Anything that is not a JSON array of
 * acceptable entries = NOTHING approved (fail closed), never the defaults: a
 * superuser who cut the list down must not get Claude's entries back because
 * of a typing slip.
 */
function listInForce(raw, defaults, entryOk) {
  if (raw == null || String(raw).trim() === '') return defaults.slice();
  let a;
  try { a = JSON.parse(raw); } catch (_) { return []; }
  if (!Array.isArray(a) || a.length > MAX_LIST) return [];
  if (!a.every((x) => entryOk(x) === true)) return [];
  return a;
}

const redirectListInForce = (raw) => listInForce(raw, DEFAULT_REDIRECT_URIS, checkRedirectEntry);
const hostListInForce = (raw) => listInForce(raw, DEFAULT_CLIENT_HOSTS, (h) => isHostname(h) || 'is not a lower-case domain name');

/** lib/settingsRegistry `check` for the two list settings: (value) → true | message. */
function checkListSetting(value, entryOk, what) {
  let a;
  try { a = JSON.parse(value); } catch (_) { return 'must be a JSON list'; }
  if (!Array.isArray(a)) return 'must be a JSON list';
  if (a.length > MAX_LIST) return `at most ${MAX_LIST} ${what}`;
  for (const x of a) {
    const r = entryOk(x);
    if (r !== true) return `${JSON.stringify(x)} ${r}`;
  }
  if (new Set(a).size !== a.length) return 'has the same entry twice';
  return true;
}
const checkRedirectListSetting = (v) => checkListSetting(v, checkRedirectEntry, 'return addresses');
const checkHostListSetting = (v) => checkListSetting(v, (h) => isHostname(h) || 'is not a lower-case domain name (write claude.ai — no scheme, no path)', 'hosts');

module.exports = {
  DEFAULT_REDIRECT_URIS,
  DEFAULT_CLIENT_HOSTS,
  MAX_ID_LEN,
  MAX_DOC_BYTES,
  FETCH_TIMEOUT_MS,
  isHostname,
  loopbackWithoutPort,
  checkRedirectEntry,
  matchRedirect,
  checkClientId,
  checkDocument,
  fetchDocument,
  redirectListInForce,
  hostListInForce,
  checkRedirectListSetting,
  checkHostListSetting,
};
