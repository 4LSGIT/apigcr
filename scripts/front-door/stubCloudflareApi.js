// scripts/front-door/stubCloudflareApi.js
//
/**
 * A local stand-in for the part of Cloudflare's API that wrangler 4.168.0
 * calls for `whoami`, `deploy`, `secret put`, `secret list` and
 * `auth token`, plus the three GETs scripts/frontDoor.js makes itself, the
 * one POST of its `routes` stage (a zone's Workers route: routePost below),
 * and — for `prove` — the paths of the APP a public host's proofs ask, and the
 * app's answers on a PORTAL host (portalHostAnswer below, a copy of the
 * allowlist in routes/pageLanding.js), and on a CLIENT's own hostname — a
 * landing host (landingHostAnswer below, a copy of that file's dead end) —
 * plus the Cloudflare for SaaS calls of the `platform` and `hostname` stages
 * (custom hostnames, the fallback origin, the quota: saasHandle below). It
 * RECORDS every request (method, URL, headers, body) so a rehearsal can
 * assert what the real CLI sent (scripts/front-door/stubRun.js).
 *
 * WHERE EACH SHAPE COMES FROM. A stand-in modelled on memory mirrors its
 * author's mistakes (CLAUDE.md, phone-delivery S2), so every answer below is
 * one of:
 *   [src]  what wrangler 4.168.0 itself reads from the answer
 *          (wrangler-dist/cli.js; the function is named at the route)
 *   [live] what the real API answered to a read-only call on 2026-12-08
 *   [doc]  developers.cloudflare.com/api
 *   [docs 2026-12-10]  the custom-hostname pages of developers.cloudflare.com
 *          read that day; what those pages do not say is marked UNVERIFIED
 *          at the line, and the script depends on none of it
 * Fields wrangler does not read are left out rather than invented. What the
 * REAL API would refuse that this accepts is unknown by construction: the
 * rehearsal proves what wrangler SENDS and that the script handles what
 * wrangler reports — not that Cloudflare accepts it.
 *
 * Envelope [live][doc]: { success, errors: [{ code, message }], messages, result }.
 * A missing Worker [live]: HTTP 404, code 10007,
 * "This Worker does not exist on your account."; the services endpoint
 * [src isWorkerNotFoundError]: 10090.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

// ── a PORTAL host, as the app answers one ───────────────────────────────────
// [src routes/pageLanding.js: PORTAL_FILE_RE, PORTAL_SHORTLINK_RE, portalAllowed, portalNotFound, servePortalHost,
//  isMigratedPath and its route patterns] — copies; tests/frontDoorScript.test.js reads that file and fails when a
//  pattern or a line of the allowlist no longer stands there as it does here.
const PORTAL_FILE_RE = /^\/portal\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const PORTAL_SHORTLINK_RE = /^\/r\/[^/]+$/;
const FRONT_DOOR_DIAG = '/api/readonly/front-door';
const MIGRATED = [
  /^\/f\/[^/]+$/, /^\/(?:book|b)\/[^/]+$/, /^\/m(?:\/[^/]*)?$/, /^\/v\/[^/]+$/,
  /^\/t\/[A-Za-z0-9_-]{10,40}$/, /^\/d\/[A-Za-z0-9_-]{10,40}$/, /^\/d\/[A-Za-z0-9_-]{10,40}\/[A-Za-z0-9_-]{1,64}$/,
  /^\/c\/[A-Za-z0-9_-]{10,40}$/, /^\/c\/[A-Za-z0-9_-]{10,40}\/[A-Za-z0-9_-]{1,64}$/, /^\/u\/[A-Za-z0-9_-]{10,40}$/,
];

/** portalAllowed: `p` is req.path — the path as sent, not decoded, not normalized. */
function portalAllowed(method, p, fromFrontDoor) {
  const isRead = method === 'GET' || method === 'HEAD';
  if (p.includes('%') || p.includes('\\') || p.includes('//')) return false;
  if (p === '/portal' || p === '/portal/') return isRead;
  if (PORTAL_FILE_RE.test(p)) return isRead && !p.includes('..');
  if (p.startsWith('/api/portal/')) return (isRead || method === 'POST') && !p.split('/').includes('..');
  if (p === '/favicon.ico') return isRead;
  if (p === FRONT_DOOR_DIAG) return (isRead || method === 'POST') && fromFrontDoor;
  return false;
}

/** isMigratedPath, for the paths a portal host redirects (the ext-mode form renderer needs the query). */
function isMigratedPath(p, query) {
  if (p === '/p' || p === '/p/' || p.startsWith('/p/')) return true;
  if (p === '/forms/render.html' && query.get('ext') === '1') return true;
  return MIGRATED.some((re) => re.test(p));
}

/**
 * servePortalHost: null = the request falls through to normal routing; else
 * the answer. `publicHost` = the host a short link or a migrated public path
 * is sent to (the brand's primary public host, else the firm's), or null.
 */
function portalHostAnswer(method, rawUrl, { fromFrontDoor = true, publicHost = null } = {}) {
  const q = rawUrl.indexOf('?');
  const p = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  if (portalAllowed(method, p, fromFrontDoor)) return null;
  const notFound = { status: 404, text: 'Not Found', headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } };
  if (method === 'GET' || method === 'HEAD') {
    if (p === '/') return { status: 302, text: '', headers: { 'cache-control': 'no-store', location: '/portal/' } };
    if (PORTAL_SHORTLINK_RE.test(p) || isMigratedPath(p, new URLSearchParams(q >= 0 ? rawUrl.slice(q + 1) : ''))) {
      if (!publicHost) return notFound;
      return { status: 302, text: '', headers: { 'cache-control': 'no-store', location: 'https://' + publicHost + rawUrl } };
    }
  }
  return notFound;
}

// ── a CLIENT's own hostname: a landing host, as the app answers one ─────────
// [src routes/pageLanding.js: deadPage — `Cache-Control: no-store`, then a 302 (303 for a POST) to the site when it is
//  an http(s) URL, else 404 text "Not found"; landingAllowed — `/api/manage-config` for a read, the diagnostic path only
//  for a request the front door sent; the host middleware's last step — 405 for any other method]. A copy of the DEAD
//  END only: of the allowlist, the three lines `prove` asks are here, and the line of a landing page's visit report
//  (`PAGE_VISIT_RE`, a POST and nothing else — the page's own script sends it with no key), and no other, so any other
//  path is answered as dead whether or not the app would serve it. tests/frontDoorScript.test.js reads that file and fails when a copied line
//  no longer stands there.
//  `canonical` = the primary of a host whose row has redirect_to_primary = 1 (a FIRM's `www`): the host middleware's
//  step 1 answers a GET / HEAD there with a 302 to the same URL on that primary, `no-store`, AFTER it has taken the
//  allowlist's decision and BEFORE it acts on it — so the allowlisted reads are redirected too, and a POST is not.
const PAGE_VISIT_RE = /^\/p\/[^/]+\/visit$/;
function landingHostAnswer(method, rawUrl, { fromFrontDoor = true, deadUrl = null, canonical = null } = {}) {
  const q = rawUrl.indexOf('?');
  const p = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  const isRead = method === 'GET' || method === 'HEAD';
  if (canonical && isRead) return { status: 302, text: '', headers: { 'cache-control': 'no-store', location: 'https://' + canonical + rawUrl } };
  if (PAGE_VISIT_RE.test(p)) { if (method === 'POST') return null; }
  else if (p === '/api/manage-config') { if (isRead) return null; }
  else if (p === '/theme.css') { if (isRead) return null; }
  else if (p === FRONT_DOOR_DIAG) { if ((isRead || method === 'POST') && fromFrontDoor) return null; }
  if (!isRead && method !== 'POST') return { status: 405, text: 'Method Not Allowed', headers: { allow: 'GET, HEAD, POST', 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } };
  const url = String(deadUrl || '').trim();
  if (/^https?:\/\//i.test(url)) return { status: method === 'POST' ? 303 : 302, text: '', headers: { 'cache-control': 'no-store', location: url } };
  return { status: 404, text: 'Not found', headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } };
}

// [src public/theme.css: a static file, the same bytes on every host that serves it]
const THEME_CSS = ':root{--stand-in:1}';

function createStub({ accountId, otherAccountId, zoneName = 'example-platform.test', appCommit = 'stubstubstubstubstubstubstubstubstubstub' } = {}) {
  const requests = [];                 // every request, in order
  const unmodelled = [];               // requests no route below knows
  const scripts = new Map();           // name → { secrets: Map, versions: [], subdomain, uploads: [], lastDeployedFrom }
  const fail = { secretPut: 0, secretPutSkip: 0 };   // after secretPutSkip more PUT …/secrets, the next secretPut of them answer an error
  const routes = [];                   // zone routes: { id, pattern, script }
  const domains = [];                  // Custom Domains: { id, hostname, service, zone_id, zone_name }
  const zoneId = 'c'.repeat(32);
  const uuid = () => crypto.randomUUID();
  // other zones of the account (a brand's own domain): name → { id, routes: [{ id, pattern, script }] }.
  // A path route is a route like any other: only its pattern differs.
  // A zone's `status` is what Cloudflare says of it [docs 2026-12-10, List Zones: initializing | pending | active | moved];
  // zoneState.status is the platform zone's. A rehearsal bends either to show a zone that is not active.
  const zones = new Map();
  const zoneState = { status: 'active' };
  const addZone = (name) => {
    const z = { id: crypto.createHash('md5').update(name).digest('hex'), name, status: 'active', routes: [] };
    zones.set(name, z);
    return z;
  };
  // A zone that carries Cloudflare for SaaS: custom hostnames, a fallback origin, a quota. Its calls are answered only
  // to `token` (an API token of the stand-in's own — wrangler's login token is refused there, as a token without the
  // permission would be). What a rehearsal bends:
  //   auth        401 | 403: every custom-hostname call is refused, whatever token it carries
  //   delayMs     every custom-hostname call is answered this late (a time limit is then what ends it)
  //   postLost    the next POST creates the hostname and answers 500 (the answer was lost, the write was not)
  //   postRefuse  the next POST creates nothing and answers 500
  //   deleteKeeps the next DELETE answers success and deletes nothing
  //   fallback    null = not set
  const addSaasZone = (name, { token, fallbackOrigin = 'fallback.' + name } = {}) => {
    const z = addZone(name);
    z.saas = {
      token, hostnames: [], auth: null, delayMs: 0, postLost: 0, postRefuse: 0, deleteKeeps: 0, posts: [], deletes: [],
      fallback: { origin: fallbackOrigin, status: 'active', errors: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
      quota: { allocated: 100, hard_cap: 50000 },
    };
    return z;
  };
  /**
   * A custom hostname one step further along [docs 2026-12-10, "Hostname validation" status table and the two enums
   * of List Custom Hostnames]: created `pending` / ssl `initializing` → `pending` / `pending_validation` (the client's
   * record is not there yet: both carry an error) → `active` / `pending_validation` (the record is seen; the
   * certificate is not issued) → `active` / `active`. → the record's new [status, ssl.status]
   */
  // TXT validation [docs 2026-12-16, Cloudflare for SaaS "TXT" validation: ssl.method "txt"; a GET after creation
  // carries ssl.validation_records[] { status, txt_name: "_acme-challenge.<hostname>", txt_value }]. INVENTED here, and
  // nothing leans on it: the value itself (32 hex characters, as one of the documentation's own examples — the shape
  // the script's masker would shred), that there is exactly one record, and that the list is emptied once the
  // certificate is active. UNVERIFIED and deliberately modelled as the ruling hopes: the certificate of a `txt`
  // hostname turns active (txtIssue) while the hostname itself is still `pending` — i.e. before the tenant's DNS points
  // at the zone. Whether Cloudflare does that for a hostname whose zone is already on Cloudflare is what the first
  // real run settles.
  const txtRecords = (rec) => [{ status: 'pending', txt_name: `_acme-challenge.${rec.hostname}`, txt_value: crypto.createHash('md5').update('stand-in dcv ' + rec.id).digest('hex') }];
  /** the tenant has created the TXT record: the certificate is issued; the hostname's own status does not move */
  const txtIssue = (rec) => { rec.ssl.status = 'active'; delete rec.ssl.validation_records; delete rec.ssl.validation_errors; return [rec.status, rec.ssl.status]; };
  const walk = (rec) => {
    const at = `${rec.status}/${rec.ssl.status}`;
    if (rec.ssl.method === 'txt' && at === 'pending/initializing') {
      rec.ssl.status = 'pending_validation';
      rec.ssl.validation_records = txtRecords(rec);
      rec.verification_errors = ['stand-in: custom hostname does not CNAME to this zone.'];
      return [rec.status, rec.ssl.status];
    }
    if (at === 'pending/initializing') {
      rec.ssl.status = 'pending_validation';
      rec.verification_errors = ['stand-in: the hostname does not point at the zone yet'];
      rec.ssl.validation_errors = [{ message: 'stand-in: the validation request found nothing at the hostname' }];
    } else if (at === 'pending/pending_validation') { rec.status = 'active'; delete rec.verification_errors; }
    else if (at === 'active/pending_validation') { rec.ssl.status = 'active'; delete rec.ssl.validation_errors; }
    return [rec.status, rec.ssl.status];
  };
  const seedHostname = (z, hostname, over = {}) => {
    const rec = { id: uuid(), hostname, status: 'pending', ssl: { id: uuid(), status: 'initializing', method: 'http', type: 'dv' }, created_at: new Date().toISOString(), ...over };
    z.saas.hostnames.push(rec);
    return rec;
  };
  // The app as `prove` sees it, off until a rehearsal sets it:
  //   { key, host, kind, mode, throughHost, cache, keyless }   throughHost = the Host header (host:port) that means
  //   "this request came through the Worker"; any other Host is the direct path. cache = a cf-cache-status to answer with.
  // For a PORTAL host also: portal: true (the allowlist above holds for every request through the host), brand (the
  //   row's brand id or null — it decides the branding route's Cache-Control), publicHost (where /r/… and /p go),
  //   open (one path the allowlist does NOT hold for: it answers 200, as the staff app would — a gate that leaks).
  const app = { on: null };
  const PORTAL_JS = 'console.log("the portal\'s own script");';

  const ok = (result, extra = {}) => ({ status: 200, body: { success: true, errors: [], messages: [], result, ...extra } });
  const err = (status, code, message) => ({ status, body: { success: false, errors: [{ code, message }], messages: [], result: null } });
  const missing = () => err(404, 10007, 'This Worker does not exist on your account.');

  /**
   * Cloudflare for SaaS on zone `z` [docs 2026-12-10]:
   *   GET    /custom_hostnames            query `hostname` ("Fully qualified domain name to match against"), `id`, `page`
   *                                       (default 1), `per_page` (5–1000, default 20); result[] and
   *                                       result_info { count, page, per_page, total_count, total_pages }
   *   POST   /custom_hostnames            body `hostname` (required), `ssl` { method, type }; the answer "may not
   *                                       return" the validation records — a later GET does: none are in it here
   *   GET    /custom_hostnames/{id}       the record
   *   DELETE /custom_hostnames/{id}       the example's result is { id }
   *   GET    /custom_hostnames/fallback_origin   result { origin, status, errors, created_at, updated_at }
   *   GET    /custom_hostnames/quota      allocated, used, exceeded, hard_cap
   * A record: id, hostname, status, ssl { id, status, method, type, validation_errors[{ message }] },
   * verification_errors[strings], created_at — the fields the script reads and the pages show.
   * UNVERIFIED, each chosen so that the script must not lean on it:
   *   - whether the `hostname` filter is exact: here it MATCHES ANY NAME THAT CONTAINS the value, so a script that
   *     took the first result for the name would be caught;
   *   - the body and code of a 401 / 403, of a duplicate POST (409 here), of a POST past the quota, of a GET or DELETE
   *     of an id that does not exist (404 here), and of a fallback origin that is not set (404 here);
   *   - that the quota answer comes in the usual envelope, and that DELETE's does.
   */
  function saasHandle(z, method, tail, u, bodyBuf, headers) {
    const S = z.saas;
    if (S.auth) return err(S.auth, 10000, 'Authentication error');
    if (headers.authorization !== 'Bearer ' + S.token) return err(403, 10000, 'Authentication error');
    const used = () => S.hostnames.length;
    if (method === 'GET' && tail === '/fallback_origin') return S.fallback ? ok({ ...S.fallback }) : err(404, 1414, 'stand-in: no fallback origin is set');
    if (method === 'GET' && tail === '/quota') return ok({ allocated: S.quota.allocated, used: used(), exceeded: used() > S.quota.allocated, hard_cap: S.quota.hard_cap });
    if (method === 'GET' && tail === '') {
      const hn = u.searchParams.get('hostname'); const id = u.searchParams.get('id');
      const all = S.hostnames.filter((r) => (hn == null || r.hostname.includes(hn.toLowerCase())) && (id == null || r.id === id));
      const per = Math.min(1000, Math.max(5, Number(u.searchParams.get('per_page')) || 20));
      const page = Math.max(1, Number(u.searchParams.get('page')) || 1);
      const slice = all.slice((page - 1) * per, page * per);
      return ok(slice.map((r) => JSON.parse(JSON.stringify(r))), { result_info: { count: slice.length, page, per_page: per, total_count: all.length, total_pages: Math.ceil(all.length / per) } });
    }
    if (method === 'POST' && tail === '') {
      let b;
      try { b = JSON.parse(bodyBuf.toString('utf8')); } catch (_) { return err(400, 1400, 'stand-in: the body is not JSON'); }
      S.posts.push(b);
      if (!b || typeof b.hostname !== 'string' || !b.hostname) return err(400, 1400, 'stand-in: hostname is required');
      if (S.postRefuse > 0) { S.postRefuse -= 1; return err(500, 1000, 'stand-in: an unknown error has occurred'); }
      if (S.hostnames.some((r) => r.hostname === b.hostname.toLowerCase())) return err(409, 1406, 'stand-in: a custom hostname of that name exists');
      if (used() >= S.quota.hard_cap) return err(403, 1404, 'stand-in: the custom hostname quota is reached');
      const ssl = b.ssl && typeof b.ssl === 'object' ? b.ssl : {};
      const rec = seedHostname(z, b.hostname.toLowerCase(), { ssl: { id: uuid(), status: 'initializing', method: ssl.method || 'http', type: ssl.type || 'dv' } });
      if (S.postLost > 0) { S.postLost -= 1; return err(500, 1000, 'stand-in: an unknown error has occurred'); }
      return ok(JSON.parse(JSON.stringify(rec)));
    }
    const one = /^\/([0-9a-f-]{36})$/.exec(tail);
    if (!one) return null;
    const at = S.hostnames.findIndex((r) => r.id === one[1]);
    if (at < 0) return err(404, 1436, 'stand-in: no custom hostname of that id');
    if (method === 'GET') return ok(JSON.parse(JSON.stringify(S.hostnames[at])));
    if (method === 'DELETE') {
      S.deletes.push(one[1]);
      if (S.deleteKeeps > 0) S.deleteKeeps -= 1;
      else S.hostnames.splice(at, 1);
      return ok({ id: one[1] });
    }
    return null;
  }

  /**
   * POST /zones/{zone_id}/workers/routes — the `routes` stage's one write.
   * [docs 2026-12-20: developers.cloudflare.com/changelog/post/2025-04-15-workers-api-fixes/ — the Workers "Create
   *  Route" call on that URL takes { pattern, script } and its result is { id, pattern, script,
   *  request_limit_fail_open }.]
   * UNVERIFIED, each chosen so that the script must not lean on it:
   *   - whether the create call TAKES request_limit_fail_open: here it does, and `ignoresMode` makes a route that
   *     fails OPEN whatever was asked — the script must believe what it reads back, not what it sent;
   *   - whether the route LIST carries the field: here it does, and `silent` leaves it out of the answer and the list;
   *   - the status and code of a pattern that exists already (409, 10020 here): the script never posts one.
   * What a rehearsal bends, on zone.routePost:
   *   token        only this bearer may write (wrangler's login token is refused, as a token without the permission)
   *   refuse: n    the nth POST from now creates nothing and answers 500
   *   lost: n      the nth POST from now creates the route and answers 500 (the answer was lost, the write was not)
   */
  function routePost(z, bodyBuf, headers) {
    const B = z.routePost || (z.routePost = {});
    if (B.token && headers.authorization !== 'Bearer ' + B.token) return err(403, 10000, 'Authentication error');
    let b = null;
    try { b = JSON.parse(bodyBuf.toString('utf8')); } catch (_) { /* below */ }
    if (!b || typeof b.pattern !== 'string' || !b.pattern || typeof b.script !== 'string' || !b.script) return err(400, 10022, 'stand-in: a route needs a pattern and a script');
    if (z.routes.some((r) => r.pattern === b.pattern)) return err(409, 10020, 'stand-in: a route with the same pattern already exists');
    B.n = (B.n || 0) + 1;
    if (B.refuse === B.n) return err(500, 10001, 'stand-in: the route was not created');
    const r = { id: crypto.createHash('md5').update(z.id + ' ' + b.pattern).digest('hex'), pattern: b.pattern, script: b.script, ...(B.silent ? {} : { request_limit_fail_open: B.ignoresMode ? true : b.request_limit_fail_open === true }) };
    z.routes.push(r);
    if (B.lost === B.n) return err(500, 10001, 'stand-in: the answer was lost');
    return ok({ ...r });
  }

  function handle(method, url, bodyBuf, headers) {
    const u = new URL(url, 'http://stub');
    const p = u.pathname;

    // ── a hostname the app has NO active row for (a client hostname whose row is still pending), come through the
    //    front door: lib/frontDoor.js refuses it — 421, text/plain "Misdirected Request", no-store — whatever the
    //    path, key or no key. app.on.unknownHost = true, or an object that bends ONE thing of the answer:
    //    { status, cacheControl, contentType, text, noCf, noMark } ──
    if (!!app.on && app.on.unknownHost && headers.host === app.on.throughHost && !url.startsWith('/client/v4')) {
      const b = app.on.unknownHost === true ? {} : app.on.unknownHost;
      return {
        status: b.status || 421,
        text: b.text != null ? b.text : 'Misdirected Request',
        headers: { 'content-type': b.contentType || 'text/plain; charset=utf-8', 'cache-control': b.cacheControl || 'no-store', ...(b.noCf ? {} : { 'cf-ray': '8f0000000000stub-DTW' }), ...(b.noMark ? {} : { 'x-yc-refused': b.mark || 'unknown-host' }) },
      };
    }

    // ── a client's own hostname (a landing host): the dead end comes first, as the host middleware does in the app.
    //    app.on.landing = true; deadUrl = the site a dead end goes to (none: 404); open = one path that is NOT a dead
    //    end and answers 200, as the staff app would (the app does not take the host for a landing host) ──
    // ── an ADOPTED host before its DNS change: the name is NOT at the platform — the app answers it on its own road
    //    (a Cloud Run domain mapping), as a landing host and not for the front door: no cf-ray on any answer, and the
    //    diagnostic path is a dead end like any other. app.on.direct = true; deadUrl / canonical as below ──
    if (!!app.on && app.on.direct === true && headers.host === app.on.throughHost && !url.startsWith('/client/v4')) {
      const own = landingHostAnswer(method, url, { fromFrontDoor: false, deadUrl: app.on.deadUrl || null, canonical: app.on.canonical || null });
      if (own) return own;
      return { status: 200, body: {}, raw: true };
    }
    if (!!app.on && app.on.landing === true && headers.host === app.on.throughHost && !url.startsWith('/client/v4')) {
      if (app.on.open && url === app.on.open) return { status: 200, text: '<!doctype html><title>the staff app</title>', headers: { 'content-type': 'text/html; charset=utf-8' } };
      const dead = landingHostAnswer(method, url, { fromFrontDoor: true, deadUrl: app.on.deadUrl || null, canonical: app.on.canonical || null });
      // through Cloudflare, so with a cf-ray — on a dead end and a redirect as on any answer (`hostname release` reads it)
      if (dead) return { ...dead, headers: { ...dead.headers, 'cf-ray': '8f0000000000stub-DTW', ...(app.on.deadCache ? { 'cache-control': app.on.deadCache } : {}) } };
    }
    // ── a FIRM's whole public host (a landing host on every path), and the app host its cross-host cache proof asks:
    //    app.on.firm = true; canonical = the primary a redirecting row (`www`) sends every GET to; deadUrl / open /
    //    deadCache as for a client hostname; cache = a cf-cache-status on what the host serves; poison = other bytes
    //    for /theme.css through the host; appThroughHost = the Host of a routed APP host (the stand-in's second
    //    address), crossPoison = that app host answers /scripts.js with the public host's dead end, appNoCf = with no cf-ray ──
    const cfRay = { 'cf-ray': '8f0000000000stub-DTW' };
    if (!!app.on && app.on.firm === true && !url.startsWith('/client/v4')) {
      const viaFirm = headers.host === app.on.throughHost;
      const viaApp = !!app.on.appThroughHost && headers.host === app.on.appThroughHost;
      if (viaFirm) {
        if (app.on.open && url === app.on.open) return { status: 200, text: '<!doctype html><title>the staff app</title>', headers: { 'content-type': 'text/html; charset=utf-8', ...cfRay } };
        const dead = landingHostAnswer(method, url, { fromFrontDoor: true, deadUrl: app.on.deadUrl || null, canonical: app.on.canonical || null });
        if (dead) return { ...dead, headers: { ...dead.headers, ...(app.on.deadCache ? { 'cache-control': app.on.deadCache } : {}), ...(app.on.cache ? { 'cf-cache-status': app.on.cache } : {}), ...cfRay } };
      }
      if (method === 'GET' && url === '/theme.css') return { status: 200, text: viaFirm && app.on.poison ? ':root{--other:1}' : THEME_CSS, headers: { 'content-type': 'text/css; charset=utf-8', ...(viaFirm && app.on.cache ? { 'cf-cache-status': app.on.cache } : {}), ...(viaFirm ? cfRay : {}) } };
      if (method === 'GET' && url === '/scripts.js') {
        if (viaApp && app.on.crossPoison) return { ...landingHostAnswer('GET', url, { deadUrl: app.on.deadUrl || null }), headers: { 'cache-control': 'no-store', ...cfRay } };
        return { status: 200, text: 'console.log("the staff shell")', headers: { 'content-type': 'application/javascript; charset=utf-8', ...(viaApp && !app.on.appNoCf ? cfRay : {}) } };
      }
    }
    // ── a portal host: the allowlist comes first, as the gate does in the app (API calls share this server's address) ──
    const viaPortal = !!app.on && app.on.portal === true && headers.host === app.on.throughHost && !url.startsWith('/client/v4');
    if (viaPortal) {
      if (app.on.open && url === app.on.open) return { status: 200, text: '<!doctype html><title>the staff app</title>', headers: { 'content-type': 'text/html; charset=utf-8' } };
      const gate = portalHostAnswer(method, url, { fromFrontDoor: true, publicHost: app.on.publicHost || null });
      if (gate) return gate;
    }
    // [src public/portal/*: static files, served on the app host too; routes/portal.branding.js: unauthenticated,
    //  { status: 'success', … }, Cache-Control `public, max-age=300` for the firm and `no-store` on a brand's portal]
    if (app.on && (method === 'GET' || method === 'HEAD')) {
      const cf = viaPortal && app.on.cache ? { 'cf-cache-status': app.on.cache } : {};
      if (url === '/portal/login.html') return { status: 200, text: '<!doctype html><title>Client portal</title>', headers: { 'content-type': 'text/html; charset=utf-8', ...cf } };
      if (url === '/portal/portal.js') return { status: 200, text: PORTAL_JS, headers: { 'content-type': 'application/javascript; charset=utf-8', ...cf } };
      if (url === '/api/portal/branding') {
        const brand = viaPortal ? (app.on.brand == null ? null : app.on.brand) : null;
        return { status: 200, raw: true, body: { status: 'success', logo_url: null, favicon_url: null, logo_href: null, site_url: null, phone: null }, headers: { 'cache-control': brand == null ? 'public, max-age=300' : 'no-store', ...cf } };
      }
    }
    // an APP host's two proofs that are not the diagnostic route: the shell's script (a static file of public/, the same
    // bytes on both paths) and /p, which the app answers with a redirect to the public host
    // [src routes/pageLanding.js: isMigratedPath('/p') on the app host → res.redirect(302, 'https://' + host + req.originalUrl)]
    if (app.on && app.on.kind === 'app' && !app.on.portal && method === 'GET') {
      if (url === '/scripts.js') return { status: 200, text: 'console.log("the staff shell")', headers: { 'content-type': 'application/javascript; charset=utf-8', ...(headers.host === app.on.throughHost && app.on.cache ? { 'cf-cache-status': app.on.cache } : {}) } };
      if (url === '/p') return { status: 302, text: '', headers: { location: 'https://public.example.test/p' } };
    }
    // ── the stand-in for the app itself (the origin URL is proven before it is stored) ──
    if (p === '/api/version') return { status: 200, body: { commit: appCommit }, raw: true };
    // [src routes/pageLanding.js POST /p/:slug/visit + visitAnswer: ONE answer whatever the slug names — 200, no-store, { v: <22 characters> }; no key is read]
    if (PAGE_VISIT_RE.test(p) && method === 'POST') return { status: 200, body: { v: 'A'.repeat(22) }, raw: true, headers: { 'cache-control': 'no-store' } };
    // [src routes/api.readonly.js frontDoorEcho + frontDoorSeen: the fields and where each comes from; the key gate answers 401 first]
    if (p === '/api/readonly/front-door' && app.on && headers['x-readonly-api-key'] === app.on.key && (method === 'GET' || method === 'POST')) {
      const a = app.on;
      const through = headers.host === a.throughHost;
      return {
        status: 200, raw: true,
        body: {
          ok: true, commit: appCommit, mode: a.mode, from_front_door: through, host: through ? a.host : headers.host, host_kind: through ? a.kind : 'app',
          tenant: { id: 1, slug: '4lsg' },
          client_ip: '198.51.100.7', req_ip: '198.51.100.7', socket: { address: '169.254.1.1', loopback: false },
          seen: {
            method, path: url, host_header: through ? 'origin.invalid' : headers.host, x_original_host: through ? a.host : null, x_forwarded_host: null,
            x_yc_client_ip: through ? '198.51.100.7' : null, cf_connecting_ip: null, x_forwarded_for: ['198.51.100.7'], x_forwarded_proto: 'https',
            cf_worker: through ? 'stand-in.test' : null, cf_ray_present: through,
            content_length: headers['content-length'] == null ? null : headers['content-length'], transfer_encoding: headers['transfer-encoding'] || null,
            content_type: headers['content-type'] || null, secret_header_present: false,
          },
          body: method === 'POST' ? { bytes: bodyBuf.length, sha256: crypto.createHash('sha256').update(bodyBuf).digest('hex') } : null,
        },
      };
    }
    // a rehearsal's stand-in for "the brand's own site answered" the keyless question: app.on.keyless =
    //   a number   that status, somebody else's body;
    //   'bare401'  a 401 as a site behind a login gives it: no cf-ray, its own body;
    //   'nocf'     the app's own answer, but not through Cloudflare (a DNS-only record)
    const throughHost = !!app.on && headers.host === app.on.throughHost;
    if (p === '/api/readonly/front-door' && throughHost && app.on.keyless && !headers['x-readonly-api-key']) {
      if (app.on.keyless === 'bare401') return { status: 401, body: { error: 'Unauthorized' }, raw: true, headers: { 'www-authenticate': 'Basic realm="site"' } };
      if (app.on.keyless !== 'nocf') return { status: app.on.keyless, body: { error: 'not the app' }, raw: true };
    }
    // [src lib/auth.readonly.js: the missing-key answer; routes/api.readonly.js frontDoorEchoGuard: Cache-Control on every answer of the path;
    //  cf-ray: only an answer that came through Cloudflare carries one]
    if (p === '/api/readonly/front-door' && !headers['x-readonly-api-key']) {
      return { status: 401, body: { error: 'Readonly API key required (X-Readonly-Api-Key header)' }, raw: true, headers: { 'cache-control': 'no-store, no-transform', ...(throughHost && app.on.keyless !== 'nocf' ? { 'cf-ray': '8f0000000000stub-DTW' } : {}) } };
    }
    if (p === '/api/readonly/front-door') return { status: 401, body: { error: 'Invalid readonly API key' }, raw: true, headers: { 'cache-control': 'no-store, no-transform' } };
    // [src routes/manage.js: GET /api/manage-config is public and token-less; its body is not read by the script]
    // [src routes/unsubActions.js: GET /u/<unknown token> is the neutral page, 200; routes/pageLanding.js: noindex on a credentialed path;
    //  unsubActions baseHeaders: no-store]. app.on.unsub = 'site' → the brand's own site answers (no route), 'HIT' → Cloudflare's cache
    if (/^\/u\/[A-Za-z0-9_-]{10,40}$/.test(p) && method === 'GET' && app.on) {
      if (app.on.unsub === 'site') return { status: 404, body: 'Page Not Found', raw: true, headers: { 'cf-cache-status': 'HIT' } };
      return { status: 200, body: '<html>Email preferences</html>', raw: true, headers: { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store', ...(app.on.unsub ? { 'cf-cache-status': app.on.unsub } : {}) } };
    }
    // [src public/theme.css by express.static: text/css] a routed static file of a brand's public host. app.on.asset =
    //  'site' → the brand's own site answers (no route: its HTML 404, from the cache), 'HIT' / 'MISS' → that cf-cache-status
    if (p === '/theme.css' && method === 'GET' && app.on && headers.host === app.on.throughHost) {
      if (app.on.asset === 'site') return { status: 404, text: '<html>Page Not Found</html>', headers: { 'content-type': 'text/html; charset=utf-8', 'cf-cache-status': 'HIT' } };
      return { status: 200, text: THEME_CSS, headers: { 'content-type': 'text/css; charset=utf-8', ...(app.on.asset ? { 'cf-cache-status': app.on.asset } : {}) } };
    }
    if (p === '/api/manage-config' && method === 'GET' && app.on) return { status: 200, body: {}, raw: true, headers: app.on.cache ? { 'cf-cache-status': app.on.cache } : {} };
    if (!p.startsWith('/client/v4')) return { status: 404, body: { error: 'not found' }, raw: true };
    const api = p.slice('/client/v4'.length);

    // ── whoami [src getUserInfo / fetchAllAccounts: /user/tokens/verify, /user, /accounts, /memberships] ──
    if (method === 'GET' && api === '/user/tokens/verify') return ok({ id: 'f'.repeat(32), status: 'active' });
    if (method === 'GET' && api === '/user') return ok({ id: 'e'.repeat(32), email: 'stub-user@example.test' });
    if (method === 'GET' && api === '/accounts') {
      return ok([{ id: accountId, name: 'Stub IT account' }, { id: otherAccountId, name: 'Stub other account' }], { result_info: { page: 1, per_page: 50, count: 2, total_count: 2, total_pages: 1 } });
    }
    if (method === 'GET' && api === '/memberships') {
      return ok([{ id: 'm1', account: { id: accountId, name: 'Stub IT account' } }, { id: 'm2', account: { id: otherAccountId, name: 'Stub other account' } }], { result_info: { page: 1, per_page: 50, count: 2, total_count: 2, total_pages: 1 } });
    }

    // ── zones and routes: the script's own GETs [live 2026-12-08: result[].id / .name / .plan.name; routes result[].pattern / .script] ──
    if (method === 'GET' && api === '/zones') {
      const mine = u.searchParams.get('account.id') === accountId;
      const hit = mine && u.searchParams.get('name') === zoneName;
      const more = mine ? zones.get(u.searchParams.get('name')) : null;
      // more.account bends the answer's own account: null = the key is left out, an object = that account (a zone
      // RETURNED to the account-filtered question that does not say it is the account's — the caller must not take it)
      if (more) return ok([{ id: more.id, name: more.name, status: more.status, plan: { name: 'Free Website' }, ...(more.account === null ? {} : { account: more.account || { id: accountId } }) }]);
      return ok(hit ? [{ id: zoneId, name: zoneName, status: zoneState.status, plan: { name: 'Free Website' }, account: { id: accountId } }] : []);
    }
    if (method === 'GET' && api === `/zones/${zoneId}/workers/routes`) return ok(routes.map((r) => ({ ...r })));
    for (const z of zones.values()) {
      // z.routesCut: n = the list says it holds n more routes than it returns (a result_info whose total_count is above
      // the rows) — UNVERIFIED that Cloudflare ever pages this list; the script must not take a part of it for the list
      if (method === 'GET' && api === `/zones/${z.id}/workers/routes`) return ok(z.routes.map((r) => ({ ...r })), z.routesCut ? { result_info: { page: 1, per_page: z.routes.length, count: z.routes.length, total_count: z.routes.length + z.routesCut, total_pages: 2 } } : undefined);
      if (method === 'POST' && api === `/zones/${z.id}/workers/routes`) return routePost(z, bodyBuf, headers);
    }
    for (const z of zones.values()) {
      if (!z.saas || !api.startsWith(`/zones/${z.id}/custom_hostnames`)) continue;
      const out = saasHandle(z, method, api.slice(`/zones/${z.id}/custom_hostnames`.length), u, bodyBuf, headers);
      return out && z.saas.delayMs ? { ...out, delayMs: z.saas.delayMs } : out;
    }
    // [docs 2026-12-09: GET /accounts/:id/workers/domains?hostname= | zone_id= → result[].hostname / .service / .zone_id]
    if (method === 'GET' && api === `/accounts/${accountId}/workers/domains`) {
      const hn = u.searchParams.get('hostname'); const zid = u.searchParams.get('zone_id');
      return ok(domains.filter((d) => (hn == null || d.hostname === hn) && (zid == null || d.zone_id === zid)).map((d) => ({ ...d })));
    }

    const m = /^\/accounts\/([^/]+)\/workers\/(services|scripts|workers)\/([^/]+)(\/.*)?$/.exec(api);
    if (!m) return null;
    const [, acct, kind, name, tail = ''] = m;
    if (acct !== accountId) return err(403, 10000, 'Authentication error');
    const s = scripts.get(name);

    // [src deploy: `const { default_environment: { script } } = serviceMetaData`, script.tag / .tags / .last_deployed_from]
    if (kind === 'services' && method === 'GET' && !tail) {
      if (!s) return err(404, 10090, 'workers.api.error.service_not_found');
      return ok({ id: name, default_environment: { environment: 'production', script: { tag: s.tag, tags: [], last_deployed_from: s.lastDeployedFrom } } });
    }
    // [src getWorkerSubdomain: GET /workers/workers/:name → .subdomain; 404 + 10007 falls back to …/scripts/:name/subdomain]
    if (kind === 'workers' && method === 'GET' && !tail) {
      if (!s) return missing();
      return ok({ id: s.tag, name, subdomain: { ...s.subdomain } });
    }
    if (kind !== 'scripts') return null;

    // ── upload: the first deploy [src deploy: PUT …/scripts/:name?excludeScript=true&bindings_inherit=strict, multipart;
    //    reads startup_time_ms, deployment_id, id, etag] ──
    if (method === 'PUT' && !tail) {
      const first = !s;
      const sc = s || { secrets: new Map(), versions: [], uploads: [], subdomain: { enabled: true, previews_enabled: true }, tag: uuid().replace(/-/g, ''), lastDeployedFrom: 'wrangler' };
      const versionId = uuid();
      sc.uploads.push({ via: 'PUT script', body: bodyBuf, contentType: headers['content-type'] || '' });
      sc.versions.unshift({ id: versionId, number: sc.versions.length + 1, secrets: [...sc.secrets.keys()] });
      scripts.set(name, sc);
      return ok({ id: name, etag: 'stub-etag', deployment_id: versionId.replace(/-/g, ''), startup_time_ms: 1, created: first });
    }
    if (!s) return missing();

    // [src fetchLatestDeployments: `const { deployments } = …`; each .versions[{version_id, percentage}]]
    if (method === 'GET' && tail === '/deployments') {
      return ok({ deployments: s.versions.length ? [{ id: uuid(), source: 'wrangler', strategy: 'percentage', author_email: 'stub-user@example.test', created_on: new Date().toISOString(), versions: [{ version_id: s.versions[0].id, percentage: 100 }] }] : [] });
    }
    // [src createDeployment: POST …/deployments { strategy, versions:[{version_id, percentage}] }]
    if (method === 'POST' && tail === '/deployments') return ok({ id: uuid() });
    // [src deploy (Worker exists): POST …/versions multipart; reads .id, .startup_time_ms, .resources.script.etag]
    if (method === 'POST' && tail === '/versions') {
      const versionId = uuid();
      s.uploads.push({ via: 'POST versions', body: bodyBuf, contentType: headers['content-type'] || '' });
      s.versions.unshift({ id: versionId, number: s.versions.length + 1, secrets: [...s.secrets.keys()] });
      return ok({ id: versionId, number: s.versions.length, startup_time_ms: 1, resources: { script: { etag: 'stub-etag' }, bindings: [] }, metadata: { source: 'wrangler' } });
    }
    // [src fetchDeployableVersions: `const { items: versions } = …`]
    if (method === 'GET' && tail === '/versions') return ok({ items: s.versions.map((v) => ({ id: v.id, number: v.number, metadata: { source: 'wrangler', created_on: new Date().toISOString() } })) });
    if (method === 'GET' && /^\/versions\/[^/]+$/.test(tail)) {
      const v = s.versions.find((x) => x.id === tail.split('/')[2]);
      return v ? ok({ id: v.id, number: v.number, metadata: { source: 'wrangler', created_on: new Date().toISOString() }, resources: { bindings: [], script: { etag: 'stub-etag' }, script_runtime: {} } }) : err(404, 10021, 'version not found');
    }
    // [src patchNonVersionedScriptSettings: PATCH …/script-settings; failure is caught and warned]
    if (tail === '/script-settings' && (method === 'PATCH' || method === 'GET')) return ok({ logpush: false, tags: [], observability: { enabled: false } });
    // [src: GET …/settings is read for bindings / tags before an upload]
    if (method === 'GET' && tail === '/settings') return ok({ bindings: [...s.secrets.keys()].map((n) => ({ name: n, type: 'secret_text' })), compatibility_date: '2026-11-01', compatibility_flags: [], tags: [] });
    // [src subdomainDeploy: POST …/subdomain { enabled, previews_enabled } with header Cloudflare-Workers-Script-Api-Date; reads .enabled / .previews_enabled]
    if (tail === '/subdomain' && method === 'POST') {
      let b = {};
      try { b = JSON.parse(bodyBuf.toString('utf8')); } catch (_) { /* recorded as sent */ }
      s.subdomain = { enabled: !!b.enabled, previews_enabled: !!b.previews_enabled };
      return ok({ ...s.subdomain });
    }
    if (tail === '/subdomain' && method === 'GET') return ok({ ...s.subdomain });
    // [src secret put: PUT …/secrets { name, text, type: 'secret_text' }; secret list: GET → [{ name, type }]]
    if (tail === '/secrets' && method === 'PUT') {
      if (fail.secretPutSkip > 0) fail.secretPutSkip -= 1;
      else if (fail.secretPut > 0) { fail.secretPut -= 1; return err(500, 10013, 'An unknown error has occurred. (stand-in failure)'); }
      let b;
      try { b = JSON.parse(bodyBuf.toString('utf8')); } catch (_) { return err(400, 10021, 'bad body'); }
      s.secrets.set(b.name, b.text);
      return ok({ name: b.name, type: 'secret_text' });
    }
    if (tail === '/secrets' && method === 'GET') return ok([...s.secrets.keys()].map((n) => ({ name: n, type: 'secret_text' })));
    // a route written by wrangler: nothing in this slice may do it — recorded, and refused
    if (tail === '/routes') return err(400, 10020, 'stand-in: no route is ever written by this script');
    return null;
  }

  const listener = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const rec = { method: req.method, url: req.url, headers: { ...req.headers }, body };
      requests.push(rec);
      let out = null;
      try { out = handle(req.method, req.url, body, req.headers); } catch (e) { out = { status: 500, body: { success: false, errors: [{ code: 1, message: 'stub threw: ' + e.message }], messages: [], result: null } }; }
      if (!out) {
        unmodelled.push(`${req.method} ${req.url}`);
        out = err(404, 7003, 'stand-in: this request is not modelled');
      }
      rec.status = out.status;
      const send = () => {
        if (res.destroyed) return;
        res.statusCode = out.status;
        res.setHeader('content-type', 'application/json');
        for (const [k, v] of Object.entries(out.headers || {})) res.setHeader(k, v);
        res.end(out.text != null ? out.text : JSON.stringify(out.body));
      };
      if (out.delayMs) setTimeout(send, out.delayMs).unref();
      else send();
    });
  };
  const server = http.createServer(listener);
  // a second address of the same stand-in: a second HOSTNAME as far as the app can tell (its Host header differs)
  const server2 = http.createServer(listener);

  return {
    requests, unmodelled, scripts, fail, routes, domains, zoneId, zoneName, zones, zoneState, addZone, addSaasZone, seedHostname, walk, txtIssue, app,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    listenAlso: () => new Promise((resolve) => server2.listen(0, '127.0.0.1', () => resolve(server2.address().port))),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server2.closeAllConnections(); const done = () => server.close(() => resolve()); if (server2.listening) server2.close(done); else done(); }),
  };
}

/** The parts of a multipart/form-data body: [{ name, filename, type, data: Buffer }]. */
function parseMultipart(body, contentType) {
  const m = /boundary=("?)([^";]+)\1/.exec(contentType || '');
  if (!m) return [];
  const delim = Buffer.from('--' + m[2]);
  const parts = [];
  let at = body.indexOf(delim);
  while (at >= 0) {
    const next = body.indexOf(delim, at + delim.length);
    if (next < 0) break;
    const part = body.subarray(at + delim.length + 2, next - 2);     // skip CRLF after the boundary, drop CRLF before the next
    const split = part.indexOf('\r\n\r\n');
    if (split >= 0) {
      const head = part.subarray(0, split).toString('utf8');
      parts.push({
        name: (/name="([^"]*)"/.exec(head) || [])[1] || null,
        filename: (/filename="([^"]*)"/.exec(head) || [])[1] || null,
        type: (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || null,
        data: part.subarray(split + 4),
      });
    }
    at = next;
  }
  return parts;
}

/**
 * For a test that drives scripts/frontDoor.js main() OUTSIDE rehearsal mode
 * (its real code path, its real URLs): a `request` that sends what the script
 * addresses to Cloudflare's API, to the app and to a host to this stand-in on
 * loopback instead. `real` is the script's own request().
 *   https://api.cloudflare.com/client/v4/…  → the stand-in's API
 *   <appOrigin>/…                           → the stand-in as the app, NOT through a host (Host: localhost)
 *   any other URL                           → the stand-in as "through the host" (Host: 127.0.0.1), IPv4 only —
 *                                             IPv6 is answered ENETUNREACH, as on a machine with no such road
 * Every call is pushed to `sent` ({ url, opts }) before it is made.
 */
function bridgeRequest(port, real, { appOrigin = null, sent = [] } = {}) {
  return async (url, opts = {}) => {
    sent.push({ url: String(url), opts });
    const u = new URL(url);
    const tail = opts.rawPath != null ? '/' : u.pathname + u.search;
    if (u.origin === 'https://api.cloudflare.com') return real(`http://127.0.0.1:${port}${tail}`, opts);
    if (appOrigin && u.origin === appOrigin) return real(`http://localhost:${port}${tail}`, opts);
    if (opts.family === 6) throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' });
    return real(`http://127.0.0.1:${port}${tail}`, { ...opts, family: undefined });
  };
}

module.exports = { createStub, parseMultipart, bridgeRequest, landingHostAnswer, portalAllowed, portalHostAnswer, isMigratedPath, PORTAL_FILE_RE, PORTAL_SHORTLINK_RE, MIGRATED };
