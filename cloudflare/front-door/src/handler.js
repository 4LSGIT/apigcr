// cloudflare/front-door/src/handler.js
//
/**
 * The front door's proxy half (hosts-routes S4b1) — the Cloudflare Worker
 * that forwards every request for a firm host to the one Cloud Run service,
 * and tells the origin three things it cannot learn any other way: that the
 * request came through us (the shared secret), which host the visitor asked
 * for, and the visitor's address. The origin's half is lib/frontDoor.js; the
 * contract between the two is pinned by tests/frontDoorWorker.test.js.
 *
 * Plain CommonJS with no Worker-only import, so jest can require it. The
 * Worker entry is src/index.mjs. This file is NOT part of the app: nothing
 * under lib/, routes/ or services/ requires it, and it is kept out of the
 * Docker image (.dockerignore).
 *
 * WHAT IT SENDS (header names are the constants below — one place):
 *   x-yc-front-door   env.FRONT_DOOR_SECRET — the proof.
 *   x-original-host   the host of the incoming URL, lower-case, no port.
 *   x-yc-client-ip    the incoming CF-Connecting-IP, when there is one.
 *                     Our own header, not cf-connecting-ip: what an origin
 *                     sees in cf-connecting-ip on a Worker subrequest depends
 *                     on the origin's kind (a non-Cloudflare origin gets what
 *                     the Worker forwards, another Cloudflare zone gets the
 *                     fixed 2a06:98c0:3600::103 — developers.cloudflare.com/
 *                     fundamentals/reference/http-headers, read 2026-12-08).
 * WHAT IT STRIPS from the visitor's request first — everything a visitor
 * could forge that the origin gives meaning to: those three,
 * x-forwarded-host, and the two tenant headers below. `host` is not copied (fetch derives the origin's from
 * the URL). Every other header goes through untouched.
 *
 * WHAT IT DOES NOT DO: read or buffer the body (it is handed on as the stream
 * it arrived as — uploads), follow a redirect (the origin's 302s are the
 * visitor's), rewrite a response, or decide anything about a path. Every
 * access decision is the origin's.
 *
 * THE CACHE. A Worker's fetch "reads through its own zone's cache, even if
 * the URL is for a non-Cloudflare site", under the SUBREQUEST's hostname
 * (developers.cloudflare.com/workers/reference/how-the-cache-works, read
 * 2026-12-08) — here the origin URL, one key for every visitor host. Left
 * alone, what a public host was told for /scripts.js (a 302 or a 404) would
 * be served to the app host asking for the same path, and a cacheable 200
 * from behind a login would be served without reaching the origin. So every
 * subrequest carries `cache: 'no-store'`. That option exists only from
 * compatibility date 2024-11-11 (flag cache_option_enabled; before it the
 * runtime throws on the field) — wrangler.toml's date must stay on or after
 * it.
 *
 * THE PATH. The target is the origin + everything after the authority of the
 * visitor's URL, sliced as a string. That is true of the STRING handed to
 * fetch only: fetch parses it like any URL (in node "/a/../b" goes out as
 * "/b" and "/a b" as "/a%20b"; "%2F" stays). What the Workers runtime sends
 * is for the first live test to show.
 *
 * Its own answers (503 not configured, 508 loop, 400 unreadable URL, 502
 * origin unreachable) are fixed plain text: never the secret, the origin URL
 * or an error message.
 */
'use strict';

const SECRET_HEADER = 'x-yc-front-door';
const HOST_HEADER = 'x-original-host';
const CLIENT_IP_HEADER = 'x-yc-client-ip';
/** Cloudflare's own header on the INCOMING request: the visitor's address. */
const CF_CLIENT_IP_HEADER = 'cf-connecting-ip';
/**
 * Reserved for the origin's own loopback self-calls, which will name their
 * tenant with these two (the id and a per-process proof). Nothing at the
 * origin reads either yet. They are removed here so that a visitor's copy
 * never travels through this Worker at all; a request that does not come
 * through it is the origin's to deal with.
 */
const TENANT_HEADER = 'x-yc-tenant';
const TENANT_PROOF_HEADER = 'x-yc-tenant-proof';
/** Removed from the visitor's request before anything is set. */
const STRIPPED_HEADERS = Object.freeze([SECRET_HEADER, HOST_HEADER, CLIENT_IP_HEADER, 'x-forwarded-host', TENANT_HEADER, TENANT_PROOF_HEADER]);
/**
 * Not copied either: the subrequest's Host is the origin's, derived by fetch
 * from the URL. A copied visitor Host would, on a runtime that sends it, ask
 * Google's front end for a host it does not route.
 */
const NOT_FORWARDED = Object.freeze(['host']);

function plain(status, text) {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * { origin, hostname, secret } when the Worker is configured, else null.
 * ORIGIN_URL must be an https origin and nothing more: no path, query,
 * fragment or credentials (a trailing "/" is allowed).
 */
function readConfig(env) {
  const rawUrl = env && typeof env.ORIGIN_URL === 'string' ? env.ORIGIN_URL.trim() : '';
  const secret = env && typeof env.FRONT_DOOR_SECRET === 'string' ? env.FRONT_DOOR_SECRET.trim() : '';
  if (!rawUrl || !secret) return null;
  if (/[?#\\\s]/.test(rawUrl)) return null;      // an empty "?" or "#" leaves no trace in a parsed URL
  let u;
  try { u = new URL(rawUrl); } catch (_) { return null; }
  if (u.protocol !== 'https:' || !u.hostname) return null;
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
  return { origin: u.origin, hostname: u.hostname.toLowerCase(), secret };
}

/**
 * The path and query of a URL string as written: everything after the
 * authority, minus a fragment. Sliced, not parsed, so this function adds no
 * rewriting of its own — the fetch that receives the result still parses it.
 * '' becomes '/'.
 */
function pathAndQuery(url) {
  const m = /^[a-z][a-z0-9+.\-]*:\/\/[^/?#]*/i.exec(url);
  if (!m) return null;
  let rest = url.slice(m[0].length);
  const hash = rest.indexOf('#');
  if (hash !== -1) rest = rest.slice(0, hash);
  if (rest === '' || rest[0] === '?') rest = '/' + rest;
  return rest;
}

function hasBody(method) {
  const m = String(method || 'GET').toUpperCase();
  return m !== 'GET' && m !== 'HEAD';
}

/**
 * @param {Request} request   the visitor's request (only url, method, headers and body are read)
 * @param {{ORIGIN_URL?: string, FRONT_DOOR_SECRET?: string}} env
 * @param {typeof fetch} [fetchImpl]  test seam
 * @returns {Promise<Response>}
 */
async function handle(request, env, fetchImpl = fetch) {
  const cfg = readConfig(env);
  if (!cfg) return plain(503, 'Service Unavailable');

  let rest;
  let host;
  try {
    host = new URL(request.url).hostname.toLowerCase();
    rest = pathAndQuery(String(request.url));
  } catch (_) {
    rest = null;
  }
  if (!host || rest === null) return plain(400, 'Bad Request');

  // Routed on the origin's own host we would call ourselves for ever.
  if (host === cfg.hostname) return plain(508, 'Loop Detected');

  let headers;
  try {
    headers = new Headers(request.headers);
    const visitorIp = (headers.get(CF_CLIENT_IP_HEADER) || '').trim();
    for (const name of STRIPPED_HEADERS) headers.delete(name);
    for (const name of NOT_FORWARDED) headers.delete(name);
    headers.set(SECRET_HEADER, cfg.secret);
    headers.set(HOST_HEADER, host);
    if (visitorIp) headers.set(CLIENT_IP_HEADER, visitorIp);
  } catch (_) {
    // a secret that is not a legal header value: not configured
    return plain(503, 'Service Unavailable');
  }

  // cache 'no-store': never read through the zone's cache (THE CACHE, above)
  const init = { method: request.method, headers, redirect: 'manual', cache: 'no-store' };
  if (hasBody(request.method) && request.body != null) {
    init.body = request.body;      // the stream itself — never read here
    init.duplex = 'half';          // the Fetch standard's requirement for a stream body
  }

  try {
    return await fetchImpl(cfg.origin + rest, init);
  } catch (_) {
    return plain(502, 'Bad Gateway');
  }
}

module.exports = {
  handle, readConfig, pathAndQuery,
  SECRET_HEADER, HOST_HEADER, CLIENT_IP_HEADER, CF_CLIENT_IP_HEADER, TENANT_HEADER, TENANT_PROOF_HEADER, STRIPPED_HEADERS, NOT_FORWARDED,
};
