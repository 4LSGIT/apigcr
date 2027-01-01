// routes/pageLanding.js
//
/**
 * Landing Pages — public serve + form submit (Slice 1)
 * routes/pageLanding.js
 *
 * PUBLIC (no auth):
 *   GET  /p/:slug   — serve a live page's stored HTML. Draft/missing → 404.
 *   POST /p/:slug/visit — the page's own report of ONE visit (leads L3d):
 *                     the script servePage adds to every served page
 *                     (lib/pageBeacon.js) posts it. Stored by
 *                     services/pageVisitService.js as kind 'page'. ALWAYS
 *                     200 { v: <22 characters> } — see the route.
 *   POST /p/:slug   — accept a form submission, QUEUE it for the page's
 *                     YisraHook (the ack-first receiver's record + doorbell,
 *                     no HTTP self-call — see queueSubmission), then
 *                     303-redirect to the thank-you target. ALWAYS 303 —
 *                     never an error page, never a render on POST.
 *
 * HOST-ROUTING MIDDLEWARE (exported as `router.pageHostMiddleware`):
 *   Registered in server.js BEFORE express.static (see server.js edit) so a
 *   mapped domain's root request never falls into public/index.html. The
 *   middleware is a closure over the db pool because it runs before the
 *   req.db-attaching middleware. Two jobs (origin separation — see the
 *   block comment above pageHostMiddleware). Three kinds of host:
 *     1. LANDING HOSTS (the active public rows of `hosts`, read through
 *        lib/publicHosts.js): serve ONLY the public
 *        allowlist + pages (prefix or root-slug) + the firm's own addresses
 *        (host_routes — services/hostRouteService.js: a host + path bound to
 *        a page, booking view, form or short link); dead-end all else,
 *     2. PORTAL HOSTS (the active role 'portal' rows of `hosts`): serve ONLY
 *        the client portal — /portal, /portal/<file>, /api/portal/* — and
 *        answer 404 to everything else: never the staff app, never an
 *        authored page, never an address (portalAllowed / servePortalHost),
 *     3. every other host (the app host, an unregistered one): never serve a
 *        page; 302 the migrated public GET surface to the canonical landing
 *        host when landing_redirect = '1'.
 *
 *   Effective host = lib/frontDoor.hostOf(req). With front_door_mode off
 *   (today): the x-original-host header falling back to req.hostname
 *   (X-Forwarded-Host aware — trust proxy is 1), both client-suppliable,
 *   which is why the gate reads the union of every candidate
 *   (isLandingRequest). In accept / enforce: x-original-host only from a
 *   request that carried the front-door secret, the raw Host from anyone
 *   else. Non-landing hosts never touch the DB here.
 *
 * Submission envelope (FLAT — deliberately not the {body,headers,...} shape
 * the /hooks/:slug HTTP receiver builds):
 *   { ...formFields, _page, _host, _ip, _referrer, _ua }
 *   Hook filters/mappers for landing pages therefore use bare paths
 *   ("website", "_page"), not "body.website". A hook wired to a landing page
 *   that ALSO receives direct POSTs at /hooks/<slug> will see two different
 *   shapes — don't share slugs between the two ingest styles. The one
 *   deliberate exception is `_catchall`: a submission whose page hook is
 *   missing or inactive lands there FLAT, marked `_unmatched: true`, beside
 *   the receiver's unmatched webhooks (see queueSubmission).
 *
 * Anti-spam (this slice, all in-memory / per-instance):
 *   - Honeypot: non-empty `website` field → silently drop, still 303.
 *   - Rate limit: 10 POSTs/min/IP (fixed window) → silently drop, still 303.
 *   Client IP = lib/frontDoor.clientIpOf(req), the key of every limiter
 *   built on lib/rateLimiter (getClientIp): the last X-Forwarded-For element, or
 *   cf-connecting-ip on a request that came through the front door. Until
 *   hosts-routes S4a this was `cf-connecting-ip || req.ip`, so any client
 *   could name its own bucket.
 *
 * Auto-mounts via the routes/ scan in server.js. `/p/:slug` is two segments,
 * so the single-segment `GET /:page` static catch-all doesn't intercept it
 * (same reasoning as /r/:slug in api.redirects.js).
 */

const express = require('express');
const router = express.Router();
const pageService = require('../services/pageService');
const hookService = require('../services/hookService');
const hostRouteService = require('../services/hostRouteService');
const bookShell = require('../lib/bookShell');
const taskQueue = require('../lib/taskQueue');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');
const tenantDb = require('../lib/tenantDb');
const pageBeacon = require('../lib/pageBeacon');
const pageVisitService = require('../services/pageVisitService');
const { makeLimiter, getClientIp } = require('../lib/rateLimiter');
const { generateToken } = require('../lib/token');
const { alert } = require('../lib/alerting');

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

/** The rate-limit key: never a header the client chose (lib/frontDoor.js). */
function clientIp(req) {
  return frontDoor.clientIpOf(req);
}

/**
 * Effective host (lib/frontDoor.hostOf). front_door_mode off: the
 * proxy-supplied original host, else Express's (XFH-aware) — a client can set
 * either. accept / enforce: x-original-host from the front door, the raw
 * Host from anyone else.
 */
function effectiveHost(req) {
  return frontDoor.hostOf(req);
}

// ── Rate limiter: fixed 60s window, 10 POSTs per IP, in-memory ──
const RL_WINDOW_MS = 60 * 1000;
const RL_MAX = 10;
const rlBuckets = new Map(); // ip -> { windowStart, count }

function rateLimited(ip) {
  const now = Date.now();
  let b = rlBuckets.get(ip);
  if (!b || now - b.windowStart >= RL_WINDOW_MS) {
    b = { windowStart: now, count: 0 };
    rlBuckets.set(ip, b);
  }
  b.count += 1;
  return b.count > RL_MAX;
}

// Sweep stale buckets so the Map can't grow unbounded.
setInterval(() => {
  const cutoff = Date.now() - RL_WINDOW_MS;
  for (const [ip, b] of rlBuckets) {
    if (b.windowStart < cutoff) rlBuckets.delete(ip);
  }
}, 5 * 60 * 1000).unref();

// ─────────────────────────────────────────────────────────────
// Serve
// ─────────────────────────────────────────────────────────────

/**
 * Dead-page response: a visitor hitting a missing/draft/malformed slug gets
 * 302'd (303 for POSTs — covers stale open tabs) to the firm site
 * (fe-firm_site_url setting → FIRM_URL env) when set, else a plain 404.
 * Better to land a lost lead on the firm's main site than a bare error.
 *
 * no-store, both answers: whether a path is dead depends on the HOST, and a
 * cache in front that keys on the origin's URL (a Cloudflare Worker's fetch
 * does) would hand a public host's 302 / 404 for /scripts.js to the app
 * host asking for the same path. Every answer this file generates that
 * depends on the host says no-store (the redirects below, the 405s).
 *
 * `to`: where a host that carries a brand sends its dead ends — the brand's
 * own site (brandDeadUrl), not the firm's. Unset, or not an http(s) URL: the
 * firm's.
 */
function deadPage(res, { post = false, to } = {}) {
  const { cfg } = require('../lib/firmConfig');
  const own = String(to || '').trim();
  const url = /^https?:\/\//i.test(own) ? own : (cfg('fe-firm_site_url') || '').trim();
  res.set('Cache-Control', 'no-store');
  if (/^https?:\/\//i.test(url)) return res.redirect(post ? 303 : 302, url);
  return res.status(404).type('text').send('Not found');
}

/**
 * The dead-end target of a public host that carries a brand (hosts.brand_id):
 * the brand's site_url when it is an http(s) URL; else undefined, which is the
 * firm's. A retired brand's host still goes to that brand's site — the host
 * row, not the brand's switch, is what says whose host it is. The site may be
 * on this very host (a brand's site hosted elsewhere, with only some paths
 * routed here: its home page is not ours) — but a request that is ALREADY at
 * the site_url's host and path is not sent there again: that address is dead
 * here, and the redirect would loop (a brand's host handed whole to the app).
 * The firm's site then. Never throws: a
 * failed read is the firm's dead end, not an error on a public host.
 */
async function brandDeadUrl(db, host, reqPath) {
  try {
    const brandId = publicHosts.brandOf(host);
    if (brandId == null) return undefined;
    const brand = await require('../services/brandService').getCached(db, brandId);   // lazy require (convention)
    const url = String((brand && brand.site_url) || '').trim();
    if (!/^https?:\/\//i.test(url)) return undefined;
    const u = new URL(url);
    const bare = (p) => pageService.trimSlashes(String(p || ''));   // linear, never a regex over a slash run
    if (publicHosts.normalize(u.hostname) === publicHosts.normalize(host) && bare(u.pathname) === bare(reqPath)) return undefined;
    return url;
  } catch (_) {
    return undefined;
  }
}

// THE one place a page's HTML leaves the app: GET /p/:slug, a root slug and an
// address (servePin) all end here — only ever with a LIVE page (a draft is a
// dead end on every path, and the Page Manager's preview reads the stored
// HTML through the staff API, never through here). The page goes out with its
// visit script added (lib/pageBeacon.js inject: the stored HTML itself when
// its opening is not read, and never twice).
function servePage(res, page) {
  res.status(200)
    .set('Content-Type', 'text/html; charset=utf-8')
    .set('Cache-Control', 'no-cache')
    .send(pageBeacon.inject(page.html, page.slug));
}

// ─────────────────────────────────────────────────────────────
// Submit (shared by /p/:slug POST and the host middleware)
// ─────────────────────────────────────────────────────────────

/**
 * Resolve the 303 Location for a page submission.
 *   absolute http(s) URL → as-is
 *   non-empty other      → treated as a page slug → /p/<slug>
 *   empty/null           → back to the URL the POST arrived on + ?submitted=1
 * Relative Locations resolve against the current host, so a submit at an
 * address on another public host stays on that host.
 */
function thankyouLocation(page, req) {
  const t = (page.thankyou_url || '').trim();
  if (/^https?:\/\//i.test(t)) return t;
  if (t) return '/p/' + encodeURIComponent(t.toLowerCase());
  const base = (req.originalUrl || '/').split('?')[0];
  return base + '?submitted=1';
}

// The receiver's reserved fallback slug (routes/api.hooks.js, lib/hookDrain.js).
const CATCHALL_SLUG = '_catchall';

/**
 * Hand a submission to the page's hook the way the ack-first receiver hands
 * it a webhook (routes/api.hooks.js, 2026-10-27): write the hook_executions
 * row QUEUED (status 'received', claimed_at NULL), AWAIT the Cloud Tasks
 * doorbell, and only then let the caller answer. lib/hookDrain runs the
 * pipeline in its own request at full CPU, re-queues a filter/transform that
 * found the code sandbox busy, and the 60 s cron drains a row whose doorbell
 * never landed.
 *
 * Until 2026-11-19 this called executeHook detached and answered at once: the
 * pipeline then ran in the post-response tail Cloud Run throttles, and a BUSY
 * failure on that path is final — only the drain retries one — so a lead
 * could end 'failed' with nothing delivered.
 *
 * Kept from the receiver, for the same reasons:
 *   - capture mode runs synchronously (it is one UPDATE + INSERT; the hook
 *     needs the receive-time decision, which a queued row skips);
 *   - `hook_async_ack` = '0' is the rollback: the old detached call;
 *   - no dedup (a form post has no provider event id);
 *   - the CATCH-ALL (Fred, 2026-11-19): a page whose hook is missing or
 *     inactive falls back to the reserved `_catchall` hook, so the lead is
 *     stored and reviewable instead of dropped. The row keeps the page's
 *     hook_slug (recordExecution stores the slug argument), the envelope gains
 *     `_unmatched: true` — the flat shape's version of the receiver's
 *     meta.unmatched — and the drain resolves the row the same way
 *     (lib/hookDrain: slug first, then `_catchall`). A form cannot set
 *     `_unmatched` itself on a matched submission. No `_catchall` either →
 *     nothing stored, logged as an error.
 * Never throws past the caller's catch; the visitor always gets the 303.
 */
async function queueSubmission(db, page, input) {
  const slug = page.hook_slug;
  let hook = await hookService.getHookBySlug(db, slug);
  const { _unmatched: _ignored, ...fields } = input;
  input = fields;
  if (!hook) {
    hook = await hookService.getHookBySlug(db, CATCHALL_SLUG);
    if (!hook) {
      console.error(`[pages] page "${page.slug}": hook "${slug}" is missing or inactive and there is no ${CATCHALL_SLUG} hook — submission NOT recorded`);
      return;
    }
    console.warn(`[pages] page "${page.slug}": hook "${slug}" is missing or inactive — submission routed to ${CATCHALL_SLUG}`);
    input = { ...input, _unmatched: true };
  }
  if (hook.capture_mode === 'capturing') {
    await hookService.executeHook(db, slug, input, { hook });
    return;
  }
  if (!asyncAckEnabled()) {
    hookService.executeHook(db, slug, input, { hook }).catch(err => {
      console.error(`[pages] hook pipeline error (page=${page.slug}, hook=${slug}):`, err);
    });
    return;
  }
  const rec = await hookService.recordExecution(db, hook, slug, input);
  await taskQueue.enqueueHookExecutionDispatch(rec.executionId);
}

// The receiver's kill switch (routes/api.hooks.js asyncAckEnabled): only an
// explicit '0' selects the old path; unset, blank or anything else queues.
// The operator's switch, never the page's tenant's row (platformCfg).
function asyncAckEnabled() {
  const { platformCfg } = require('../lib/firmConfig');
  return platformCfg('hook_async_ack') !== '0';
}

/**
 * Handle a form POST for an already-resolved live page.
 * Contract: ALWAYS responds 303 (drops are silent). Never errors to client.
 * The 303 is sent AFTER the submission is recorded and the doorbell rung.
 */
async function handleSubmit(req, res, page) {
  const location = thankyouLocation(page, req);
  res.set('Cache-Control', 'no-store');

  try {
    const ip = clientIp(req);

    // Rate limit → silent drop, still 303
    if (rateLimited(ip)) {
      return res.redirect(303, location);
    }

    // Honeypot → silent drop, still 303
    const body = req.body || {};
    if (body.website != null && String(body.website).trim() !== '') {
      return res.redirect(303, location);
    }

    // Build the flat envelope. Meta fields spread LAST so a malicious form
    // can't spoof _page/_ip etc.
    const input = {
      ...body,
      _page: page.slug,
      _host: effectiveHost(req),
      _ip: ip,
      _referrer: req.headers['referer'] || null,
      _ua: req.headers['user-agent'] || null,
    };

    if (page.hook_slug) {
      try {
        await queueSubmission(req.db, page, input);
      } catch (err) {
        console.error(`[pages] submission hand-off failed (page=${page.slug}, hook=${page.hook_slug}) — nothing queued for the drain:`, err);
      }
    } else {
      console.warn(`[pages] submission received for page "${page.slug}" with no hook_slug — payload discarded`);
    }
  } catch (err) {
    // Never surface an error on POST — log and fall through to the redirect.
    console.error(`[pages] submit handler error (page=${page.slug}):`, err);
  }

  return res.redirect(303, location);
}

// ─────────────────────────────────────────────────────────────
// /p/:slug routes
// ─────────────────────────────────────────────────────────────

/**
 * The dead end of a /p request: the site of the brand whose host served it
 * (brandDeadUrl), else the firm's — the same answer the host middleware's own
 * dead end gives, so a missing page on a brand's address never sends the
 * visitor to the firm. Never throws (brandDeadUrl answers undefined).
 */
async function deadEnd(req, res, { post = false } = {}) {
  const to = await brandDeadUrl(req.db, effectiveHost(req), req.path);
  // After an await no caller's try sees a throw: answer here, never hang.
  try {
    return deadPage(res, { post, to });
  } catch (err) {
    console.error('[pageLanding] dead end failed:', err && err.message);
    if (!res.headersSent) res.status(404).type('text').send('Not found');
  }
}

// Bare /p or /p/ (no slug) — same dead-page treatment as a bad slug.
router.get(['/p', '/p/'], (req, res) => deadEnd(req, res));
router.post(['/p', '/p/'], (req, res) => deadEnd(req, res, { post: true }));

router.get('/p/:slug', async (req, res) => {
  try {
    if (!pageService.SLUG_RE.test(String(req.params.slug || '').toLowerCase())) {
      return deadEnd(req, res);
    }
    const page = await pageService.getPageBySlug(req.db, req.params.slug);
    if (!page || page.status !== 'live') {
      return deadEnd(req, res);
    }
    return servePage(res, page);
  } catch (err) {
    console.error('GET /p/:slug error:', err);
    return deadEnd(req, res);
  }
});

// ─────────────────────────────────────────────────────────────
// POST /p/:slug/visit — one visit to a landing page (leads L3d)
//
// The twin of POST /api/book/:slug/visit (routes/booking.js): the page's own
// script reports once per load (lib/pageBeacon.js), and the visit is stored
// as kind 'page' with the page's id — the host name it was served on, the
// time, and where the visitor came from as the page's own address said it
// (lib/pageVisit.js cleanVisit; never an address, a user agent, a full URL
// or a click id).
//
// ONE ANSWER, always: 200 { v: <22 characters> }, no-store — a counted visit,
// an unknown slug, a draft, a body that is too long, a limited client and a
// failed write all read the same, so the route tells nobody which pages
// exist. A failed write raises the one warning alert a day the booking
// page's route raises (page_visit_write_failed).
//
// The slug is in the PATH because an address (acme.com/offer) does not say
// which page it serves; the script is told its page's slug by the server. A
// live page's slug is no secret: /p/<slug> serves it on every public host.
// Three segments, so POST /p/:slug (the form submit) never sees it. Under
// /p/ on purpose: a brand's host on someone else's site already routes that
// prefix to the app (scripts/front-door/lib.js PUBLIC_ROUTE_PATHS).
// req.params.slug is a string by construction; the body is judged value by
// value in lib/pageVisit.js before anything reaches SQL.
// ─────────────────────────────────────────────────────────────
const VISIT_BODY_MAX = 2048;                          // what a report may announce (routes/booking.js)
const visitLimited = makeLimiter(60 * 1000, 30);      // visit reports — their own bucket, the booking page's numbers

/** The one answer of the visit route. `token` — the stored visit's; absent, a fresh one that names nothing. */
function visitAnswer(res, token) {
  return res.status(200).set('Cache-Control', 'no-store').json({ v: token || generateToken() });
}

router.post('/p/:slug/visit', async (req, res) => {
  try {
    if (visitLimited(getClientIp(req))) return visitAnswer(res);
    const announced = Number(req.headers['content-length']);
    if (announced > VISIT_BODY_MAX) return visitAnswer(res);
    const slug = String(req.params.slug || '').toLowerCase();
    if (!pageService.SLUG_RE.test(slug)) return visitAnswer(res);
    const page = await pageService.getPageBySlug(req.db, slug);
    if (!page || page.status !== 'live') return visitAnswer(res);
    const targetId = Number(page.id);
    if (!Number.isInteger(targetId) || targetId <= 0) return visitAnswer(res);
    let token = null;
    try {
      token = await pageVisitService.recordVisit(req.db, {
        kind: 'page',
        targetId,
        host: String(effectiveHost(req) || ''),
        body: req.body,
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'],
      });
    } catch (err) {
      // One row a day, however many visits fail and on whichever kind of page
      // (the booking route's dedup_key): a warning, never a page.
      const day = new Date().toISOString().slice(0, 10);
      Promise.resolve(alert(req.db, {
        source: 'app', kind: 'page_visit_write_failed', severity: 'warning',
        group_key: 'page_visit_write_failed',
        dedup_key: `page_visit_write_failed:${day}`,
        title: 'Landing page visits are not being counted',
        message:
          `A visit to the landing page "${page.slug}" could not be stored (${err.code || ''} ${String(err.message).slice(0, 200)}). ` +
          'The page is served as before; visits go uncounted until this is fixed. ' +
          'If the tables page_visits / page_visit_salts do not exist: node scripts/leadsL3aMigrate.js. ' +
          'One alert a day, however many visits fail.',
      })).catch(() => {});
    }
    return visitAnswer(res, token);
  } catch (err) {
    console.error('[POST /p/:slug/visit]', err.message);
    return visitAnswer(res);
  }
});

router.post('/p/:slug', async (req, res) => {
  try {
    const page = await pageService.getPageBySlug(req.db, req.params.slug);
    if (!page || page.status !== 'live') {
      return deadEnd(req, res, { post: true });
    }
    return await handleSubmit(req, res, page);
  } catch (err) {
    console.error('POST /p/:slug error:', err);
    return deadEnd(req, res, { post: true });
  }
});

// ─────────────────────────────────────────────────────────────
// Origin separation (2026-08-16, ref/archive/ORIGIN_SEPARATION_ROLLOUT.md)
//
// WHY: everything staff-authorable-and-public (landing pages, external form
// templates carrying code/css/hooks since the 2026-08-16 reversal) executes
// authored JS in visitors' browsers. Served from app.4lsg.com those scripts
// share an origin with the staff shell's localStorage JWT. Serving the whole
// public surface from a separate LANDING ORIGIN kills that class structurally
// — localStorage is origin-scoped, so page/form JS on the landing host cannot
// read the app-origin JWT, ever. See ref/EXTERNAL_CODE_CSS_DECISION.md
// (residual #1 → resolved by this slice).
//
// Config:
//   the landing hosts — the `hosts` table, role public + status active
//                    (lib/publicHosts.js, 60s cache that keeps its last good
//                    rows). The is_primary row = canonical. None = feature OFF.
//   landing_redirect (lib/firmConfig — app_settings row, env fallback, 60s
//                    cache) '1' → non-landing hosts 302 the migrated GET
//                    surface (/p/*, /f/*, ext-mode render) to the canonical
//                    host.
//
// ON A LANDING HOST only the public allowlist responds:
//   /p, /p/:slug (GET/POST)      — landing pages (prefix form)
//   /p/:slug/visit (POST)        — a landing page's visit report (leads L3d)
//   /:slug (GET/HEAD/POST)       — landing pages at ROOT paths (the pretty
//                                  URL: 4lsg.com/mypage). Allowlist wins on
//                                  collision; slug shape = SLUG_RE, two
//                                  characters or more (one-character first
//                                  segments are reserved for the platform).
//   addresses (host_routes)      — a host + path the firm bound to a page,
//                                  booking view, form or short link. Looked up
//                                  BEFORE the canonical-host redirect, on any
//                                  landing host; the allowlist still wins, and
//                                  an address beats a root slug.
//   /f/:form_key (GET)           — external form entry (routes/f.js)
//   /forms/render.html (GET)     — the external renderer (static)
//   /forms/hooks/<name>.js (GET) — renderer hook files (static)
//   /api/ext/* (GET/POST)        — the external form API
//   /r/:slug (GET)               — redirect short-links
//   /book/:slug, /b/:slug (GET)  — booking widget shell (routes/booking.js)
//   /api/book/:slug/{config,contact,slots} (GET)
//   /api/book/:slug (POST)       — the booking pipeline
//   /m, /m/, /m/:token (GET)     — appointment self-manage shell (manage.js)
//   /api/manage-config (GET)
//   /api/m/:token, /api/m/:token/slots (GET)
//   /api/m/:token/{cancel,reschedule} (POST)
//   /v/:slug (GET)               — video landing pages (routes/videoLanding.js)
//   /api/v/:slug/{track,cta-click} (POST) — the page's own beacons
//   /t/, /d/, /c/ action links   — see their blocks below
//   /u/:token (GET/POST), /u/:token/prefs (POST) — email unsubscribe
//                                  (routes/unsubActions.js, YisraMail P3)
//   /theme.css, /css/yc-forms.css, /js/yc-forms.js, /favicon.ico (GET)
// EVERYTHING ELSE — /login, the shell, every staff/API route, every other
// static file — gets the deadPage treatment (firm-site redirect / 404). If a
// JWT could be minted or used on the landing host the boundary would be
// decorative; the allowlist contains no auth surface by construction.
//
// /f/*, ext render, /api/ext/* and the whole booking/manage set additionally
// carry X-Robots-Tag noindex: those URLs bear a bearer credential in the path
// (appt_manage_token) or the query (?case_id=, ?c=<contact_token>) and must
// never enter an index. Landing PAGES do NOT — they are marketing surface and
// stay indexable, and the booking widget is designed to be EMBEDDED in one of
// them (pages row 2 iframes /book/mich-tax-prep), so it loses nothing by
// being unindexed — the page that embeds it is the thing that should rank.
//
// ── Booking + manage on the landing host (2026-08-16, follow-up slice) ──
// Driver, stated honestly: booking.js/manage.js are REPO code, not
// staff-authored, so they never carried the JWT-snatch exposure that
// motivated origin separation. Moving them is (a) COHERENCE — every public
// link the firm sends lives on one public host, so staff never have to
// remember which surface lives where and app.4lsg.com converges on
// "staff only" — and (b) it shrinks the set of paths that must stay
// reachable on the app origin, which makes a future app-origin lockdown
// cheaper. That is the whole case; it is not a security fix.
//
// PRECEDENCE (deliberate, test-locked): the ALLOWLIST beats root-slug pages.
// The allowlist is a fixed repo-defined set; root slugs are an unbounded
// staff-authored set. If a staff-created page named "m" could shadow
// /m/:token, every appointment-management SMS the firm has ever sent would
// break SILENTLY. The reverse failure — a repo route shadowing a page — is
// loud and recoverable (the page still serves at /p/m, and it can be
// renamed). Bare /book and /b are deliberately NOT allowlisted (only the
// two-segment /book/:slug and /b/:slug are), so a marketing page whose slug
// is "book" still serves at 4lsg.com/book and collides with nothing.
// ─────────────────────────────────────────────────────────────

function normalizeHostValue(raw) {
  return String(raw || '')
    .trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

/**
 * The public hosts, normalized: the firm's first, its primary leading. The
 * first entry is where the APP host sends the migrated paths; a public host's
 * own redirects go to the primary of its group (publicHosts.primaryOfGroup).
 * With no firm host at all the first entry is a brand's — still a public
 * host, which is the point of that redirect: off the app origin.
 */
function landingHosts() {
  return publicHosts.list();
}

// A cold instance has no host list until the first load of `hosts` returns,
// and with no list a request on a public host is not gated at all. So the
// middleware holds a request until that first load has FINISHED (success or
// failure) — bounded, so nothing hangs on a database that never answers.
// After the bound, or after a failed first load, the request goes on with
// the list as it is — EMPTY, and with an empty list NOTHING is gated: a
// request on a public host falls through to next() and the app answers it
// there (/login included), and the app host does not redirect the migrated
// paths. That is the behaviour before this wait existed; lib/publicHosts.js
// ends a load that does not answer after 5 s and retries, so the state lasts
// until a load succeeds.
const HOSTS_READY_WAIT_MS = 3000;
function hostsReady(waitMs = HOSTS_READY_WAIT_MS) {
  let timer;
  const bound = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
  return Promise.race([publicHosts.ready(), bound]).finally(() => clearTimeout(timer));
}

function redirectsEnabled() {
  const { cfg } = require('../lib/firmConfig');
  return cfg('landing_redirect') === '1';
}

/**
 * LANDING MEMBERSHIP IS A SECURITY DECISION, so it must not rest on a single
 * client-suppliable header. With front_door_mode off, effectiveHost() prefers
 * x-original-host, and
 * under trust proxy req.hostname prefers X-Forwarded-Host — both arrive from
 * the client on this chain (see lib/rateLimiter's XFF note: only the LAST
 * XFF element is GFE-appended; named host headers are pass-through). Without
 * this union, authored page JS on the landing origin could same-origin-fetch
 * with `x-original-host: app.4lsg.com`, un-gate itself, reach /login on the
 * landing origin and mint a stealable JWT there — exactly the hole this
 * slice exists to close.
 *
 * Rule: if ANY host candidate (x-original-host, X-Forwarded-Host, raw Host)
 * names a landing host, landing gating applies. A spoofed header can
 * therefore only ever RESTRICT a request (harmless), never widen it: the raw
 * Host on a request that truly arrived via the landing domain mapping is the
 * landing host, and no header removes it from the candidate set.
 *
 * The candidates come from lib/frontDoor.hostCandidates: those three while
 * front_door_mode is off. In accept / enforce the set is ONE name — the
 * x-original-host of a request that proved it came through the front door,
 * else the raw Host — because the two headers are then not read from anyone
 * else, so there is nothing left for a client to forge.
 */
function isLandingRequest(req, lHosts) {
  if (!lHosts.length) return false;
  const candidates = frontDoor.hostCandidates(req);
  return candidates.some((c) => c && lHosts.includes(normalizeHostValue(c)));
}

// ─────────────────────────────────────────────────────────────
// Portal hosts (hosts-routes S4d)
//
// A `hosts` row with role 'portal' names an origin of the CLIENT PORTAL
// (portal.<brand's domain>). The portal keeps its login token in
// localStorage, so that origin must serve OUR PORTAL CODE AND NOTHING ELSE:
// the staff shell there would put a staff JWT beside it, and an authored page
// there could read the client's token. So on a portal request nothing falls
// through to the app except portalAllowed(); every other path is a plain 404
// — not deadPage's redirect: a lost portal visitor is a client, and the
// portal's own pages are where they belong.
//
//   GET/HEAD  /portal, /portal/, /portal/<file>  — public/portal/* by
//             express.static. <file> is ONE segment of letters, digits, dot,
//             dash and underscore, not starting with a dot and with no
//             "..": nothing can name a file outside public/portal (an
//             encoded slash or dot carries a '%', which the segment rule
//             refuses; req.path is not decoded).
//   GET/HEAD/POST  /api/portal/…                 — the portal's API (the
//             routes/portal.*.js files). The slash is part of the prefix:
//             /api/portal-access-admin and /api/portal-cards-admin are STAFF
//             routes and are not this. A path with a ".." segment is refused.
//   GET/HEAD  /favicon.ico
//   GET/HEAD/POST  /api/readonly/front-door      — only from the front door,
//             the public-host rule (FRONT_DOOR_DIAG in landingAllowed).
//   GET/HEAD  /                                  — 302 /portal/
//   GET/HEAD  a short link (/r/<slug>) or a migrated public path
//             (isMigratedPath: /p/…, /f/…, /b/…) — a portal card may link to
//             one site-relative (/r/payment) — 302 to the same URL on the
//             portal's brand's primary public host, else the firm's; 404
//             when there is no public host at all. Not gated on
//             landing_redirect: a portal host has nothing else to do with
//             the path. (/r/ is named here because isMigratedPath leaves it
//             out: a short link answers in place on the app host.)
//
// WHICH requests: portalHostOf — the union rule of isLandingRequest, over
// the portal hosts: ANY host candidate naming one, so a header can only
// restrict. A request whose candidates name a landing host TOO (mode off
// only) gets neither surface, a 404: the landing allowlist would put
// authored pages on the portal's origin. No portal path carries an escape,
// a backslash or an empty segment — express.static decodes what req.path
// leaves encoded. Like the landing
// gate, it knows nothing before the first load of the host list
// (hostsReady below).
// ─────────────────────────────────────────────────────────────

const PORTAL_SHORTLINK_RE = /^\/r\/[^/]+$/;
const PORTAL_FILE_RE = /^\/portal\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The portal host this request names (normalized), or '' — any candidate, like isLandingRequest. */
function portalHostOf(req) {
  const pHosts = publicHosts.portalHosts();
  if (!pHosts.length) return '';
  for (const c of frontDoor.hostCandidates(req)) {
    const h = c ? normalizeHostValue(c) : '';
    if (h && pHosts.includes(h)) return h;
  }
  return '';
}

/**
 * The portal-host allowlist. Method-aware, path-only. true = fall through to
 * normal routing (express.static, the portal's own routes).
 */
function portalAllowed(req) {
  const p = req.path;
  const m = req.method;
  const isRead = m === 'GET' || m === 'HEAD';
  // req.path is NOT decoded, and express.static decodes and normalizes what it
  // is handed: '/api/portal/..%2f..%2findex.html' would be the staff shell. No
  // portal path carries an escape, a backslash or an empty segment.
  if (p.includes('%') || p.includes('\\') || p.includes('//')) return false;
  if (p === '/portal' || p === '/portal/') return isRead;
  if (PORTAL_FILE_RE.test(p))          return isRead && !p.includes('..');
  if (p.startsWith('/api/portal/'))    return (isRead || m === 'POST') && !p.split('/').includes('..');
  if (p === '/favicon.ico')            return isRead;
  if (p === FRONT_DOOR_DIAG)           return (isRead || m === 'POST') && frontDoor.isFromFrontDoor(req);
  return false;
}

function portalNotFound(res) {
  return res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Not Found');
}

/** Answer a request on a portal host. Never next() off the allowlist. */
function servePortalHost(req, res, next, portalHost, lHosts) {
  if (portalAllowed(req)) return next();
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.path === '/') {
      res.set('Cache-Control', 'no-store');
      return res.redirect(302, '/portal/');
    }
    if (PORTAL_SHORTLINK_RE.test(req.path) || isMigratedPath(req)) {
      const to = publicHosts.primaryFor(publicHosts.brandOfHost(portalHost)) || lHosts[0];
      if (!to) return portalNotFound(res);
      res.set('Cache-Control', 'no-store');
      return res.redirect(302, 'https://' + to + req.originalUrl);
    }
  }
  return portalNotFound(res);
}

/** Hook-file names the renderer itself accepts (render.html hook loader). */
const HOOK_FILE_RE = /^\/forms\/hooks\/[a-zA-Z0-9_-]{1,80}\.js$/;
const F_ROUTE_RE   = /^\/f\/[^/]+$/;

// ── Booking (routes/booking.js) + manage (routes/manage.js) ─────────────
// ENUMERATED, not prefixed. A `p.startsWith('/api/book/')` rule would be
// shorter but would auto-admit any future route added under that prefix, and
// booking.js ALREADY contains a jwtOrApiKey route
// (POST /api/contacts/:id/booking-link — a different prefix today, but the
// "this file's namespace is public" mental model is the hazard). The public
// set here has been stable since scheduler slices 6a/9/10; adding to it
// should be a deliberate edit of this list.
const BOOK_ROUTE_RE     = /^\/(?:book|b)\/[^/]+$/;                     // shell (+ /b alias)
const API_BOOK_GET_RE   = /^\/api\/book\/[^/]+\/(?:config|contact|slots|calendar\.ics)$/;
const API_BOOK_POST_RE  = /^\/api\/book\/[^/]+$/;                     // the booking pipeline
const API_BOOK_VISIT_RE = /^\/api\/book\/[^/]+\/visit$/;              // the page's visit report (leads L3a)
const PAGE_VISIT_RE = /^\/p\/[^/]+\/visit$/;                           // a landing page's visit report (leads L3d)
const FRONT_DOOR_DIAG   = '/api/readonly/front-door';
const M_ROUTE_RE        = /^\/m(?:\/[^/]*)?$/;                        // /m, /m/, /m/:token
const API_M_GET_RE      = /^\/api\/m\/[^/]+(?:\/(?:slots|calendar\.ics))?$/;
const API_M_POST_RE     = /^\/api\/m\/[^/]+\/(?:cancel|reschedule)$/;

// ── Video landing (routes/videoLanding.js) — 2026-08-17 slice ───────────────
// Unlike booking/manage this one IS a security migration: videos.title,
// description and actions are STAFF-AUTHORED (jwtOrApiKey — any staff member)
// and rendered into HTML, which is exactly the content class origin
// separation exists for. The scheme-allowlist patch closed the known
// javascript: hole; moving the render off the JWT origin removes the class.
// Two-segment only — bare /v is NOT allowlisted; like every one-character
// first segment it is reserved, so it is a dead end and no page can claim it
// (bare /book, two letters or more, still serves a page slugged "book"). The whole authoring
// API (routes/api.videos.js, jwtOrApiKey) stays dead on the landing host;
// only these three public endpoints move. Enumerated, not prefixed, same as
// every entry above.
const V_ROUTE_RE     = /^\/v\/[^/]+$/;                                // landing page
const API_V_POST_RE  = /^\/api\/v\/[^/]+\/(?:track|cta-click)$/;      // beacon POSTs

// ── Task + decision action links — 2026-08-17 slice ────────────────────────
// routes/taskActions.js (/t/) and routes/decisionActions.js (/d/): one-click
// action pages reached from email/SMS, authorized by a bearer token in the
// PATH. Same class as /m/:token, and migrated for the same two reasons —
// staff-authored content (task titles/notes, decision questions/option
// labels) rendered into HTML, and a bearer token that should never be on the
// JWT origin. Token charset mirrors each route's own pattern
// ([A-Za-z0-9_-]{10,40}); the option value on /d/:token/:value is
// [A-Za-z0-9_-]{1,64}. Enumerated, not prefixed.
const T_ROUTE_RE      = /^\/t\/[A-Za-z0-9_-]{10,40}$/;
const T_POST_RE       = /^\/t\/[A-Za-z0-9_-]{10,40}\/(?:complete|cancel)$/;
const T_BADGE_RE      = /^\/t\/[A-Za-z0-9_-]{10,40}\/status\.svg$/;
const D_ROUTE_RE      = /^\/d\/[A-Za-z0-9_-]{10,40}$/;
const D_VALUE_RE      = /^\/d\/[A-Za-z0-9_-]{10,40}\/[A-Za-z0-9_-]{1,64}$/;
const D_POST_RE       = /^\/d\/[A-Za-z0-9_-]{10,40}\/respond$/;

// ── CTA links — 2026-10-07 (CTA arc S2, ref/CTA_DESIGN.md §5.1) ─────────────
// routes/ctaActions.js (/c/): the /d/ shape exactly — landing, per-option
// confirm, one mutating POST. In ALL THREE sets below for the /d/ reasons,
// and isMigratedPath matters most: cta_links.context_html is staff-authored
// RAW HTML, so app.4lsg.com/c/<t> must 302 to the landing host rather than
// render it on the JWT origin. Same ordering hazard as /d/: ":value" accepts
// the literal "respond", so C_POST_RE is tested BEFORE C_VALUE_RE in
// landingAllowed (test-locked).
const C_ROUTE_RE      = /^\/c\/[A-Za-z0-9_-]{10,40}$/;
const C_VALUE_RE      = /^\/c\/[A-Za-z0-9_-]{10,40}\/[A-Za-z0-9_-]{1,64}$/;
const C_POST_RE       = /^\/c\/[A-Za-z0-9_-]{10,40}\/respond$/;

// ── Email unsubscribe — 2026-10-30 (YisraMail P3, ref/YISRAMAIL_DESIGN.md §4.5) ─
// routes/unsubActions.js (/u/): the page (GET), the RFC 8058 one-click POST
// on the SAME path, and the page's form POST. Bearer token in the PATH, so
// all three are in isCredentialedPath. isMigratedPath carries U_ROUTE_RE only
// and only ever sees GET/HEAD (its gate) — the one-click POST must NEVER meet
// a 302: RFC 8058 forbids redirects, and a POST missing from landingAllowed
// would meet deadPage's 303 instead (test-locked both ways). Order in
// landingAllowed: U_PREFS_RE before U_ROUTE_RE — today '/u/<t>/prefs' cannot
// match U_ROUTE_RE (one segment after the token), but keeping the
// specific-before-general order of /d/ and /c/ means a widened U_ROUTE_RE can
// never shadow the form POST.
const U_ROUTE_RE      = /^\/u\/[A-Za-z0-9_-]{10,40}$/;          // GET page + one-click POST
const U_PREFS_RE      = /^\/u\/[A-Za-z0-9_-]{10,40}\/prefs$/;   // page form POST
// The document-request page (public/docReq.html, served as /docReq?case=<id>)
// and the four routes it calls (routes/api.checklists.js). Repo code; the
// files themselves go from the browser straight to the storage provider by
// a temporary link, never through this host. Which cases a host answers for
// is the routes' own decision (a brand's host: that brand's cases only).
const DOCS_GET_RE     = /^\/api\/public\/docs\/[^/]+$/;
const DOCS_POST_RE    = /^\/api\/public\/(?:get-upload-link|upload-landed|upload-complete)$/;

/**
 * Paths that carry a bearer credential — keep them out of indexes.
 *
 * Path-only by design (query never widens OR narrows this): making the header
 * query-dependent would invert the discipline the allowlist runs on. That
 * forces a call on the two booking/manage shapes, decided separately:
 *
 *   /m, /m/:token, /api/m/*  — appt_manage_token is a 32-hex bearer token IN
 *     THE PATH. Unambiguously credentialed, same class as /f/:key. Bare /m is
 *     tokenless but is only ever the branded invalid-link fallback — indexing
 *     an error page is pure noise, so it rides along.
 *   /book/:slug, /b/:slug, /api/book/*  — credentialed only in the `?c=`
 *     (contacts.contact_token) variant, which goes out in SMS and is exactly
 *     the kind of URL that leaks into an index via a share or a referrer. The
 *     bare form is arguably marketing — but the booking widget is a slot
 *     picker with no marketing copy, designed to be iframed into a `pages`
 *     landing page (row 2 does this). Indexing the widget instead of the page
 *     that embeds it is a net negative even ignoring the token.
 *
 * /api/manage-config is deliberately NOT here: it returns public config
 * only (booking CTA + office phone of the firm or of the host's brand, both already on the website) and
 * carries no token in any variant. Uniformity is not a reason to widen a rule
 * whose stated basis is "carries a credential".
 */
function isCredentialedPath(p) {
  return (
    F_ROUTE_RE.test(p) ||
    p === '/forms/render.html' ||
    p.startsWith('/api/ext/') ||
    BOOK_ROUTE_RE.test(p) ||
    API_BOOK_GET_RE.test(p) ||
    API_BOOK_POST_RE.test(p) ||
    API_BOOK_VISIT_RE.test(p) ||
    M_ROUTE_RE.test(p) ||
    API_M_GET_RE.test(p) ||
    API_M_POST_RE.test(p) ||
    // Task + decision action links (2026-08-17): bearer token in the PATH,
    // so noindex for the same reason /m/:token is — an indexed action URL is
    // a live one-click mutation handed to anyone who finds it.
    //
    // Contrast /v/, whose credential lives in the QUERY (?ct=). Path-only
    // matching cannot express "noindex only when the query carries a
    // credential", so /v/ handles its own robots header in
    // routes/videoLanding.js rather than being listed here.
    T_ROUTE_RE.test(p) ||
    T_POST_RE.test(p) ||
    T_BADGE_RE.test(p) ||
    D_ROUTE_RE.test(p) ||
    D_VALUE_RE.test(p) ||
    D_POST_RE.test(p) ||
    // CTA links (2026-10-07): bearer token in the path, same class as /d/.
    C_ROUTE_RE.test(p) ||
    C_VALUE_RE.test(p) ||
    C_POST_RE.test(p) ||
    // Email unsubscribe (2026-10-30): bearer token in the path.
    U_ROUTE_RE.test(p) ||
    U_PREFS_RE.test(p) ||
    // The document-request page: the case id (query on the page, path on its
    // list route) is the whole key to a client's list and upload.
    p === '/docReq' ||
    DOCS_GET_RE.test(p) ||
    DOCS_POST_RE.test(p)
  );
}

/**
 * The landing-host allowlist. Method-aware, path-only (query never widens
 * access). Returning true means "fall through to normal routing" — the
 * matching handlers are the SAME routes/static files the app host uses;
 * nothing is forked.
 */
function landingAllowed(req) {
  const p = req.path;
  const m = req.method;
  const isRead = m === 'GET' || m === 'HEAD';
  // A landing page's visit report (leads L3d, POST /p/:slug/visit below): the
  // page's own POST, to the origin that served it. BEFORE the /p/ line, which
  // would admit a read of it too: the path answers a POST and nothing else.
  if (PAGE_VISIT_RE.test(p))           return m === 'POST';
  if (p === '/p' || p === '/p/' || p.startsWith('/p/')) return isRead || m === 'POST';
  if (F_ROUTE_RE.test(p))              return isRead;
  if (p === '/forms/render.html')      return isRead;
  if (HOOK_FILE_RE.test(p))            return isRead;
  if (p.startsWith('/api/ext/'))       return isRead || m === 'POST' || m === 'OPTIONS';
  // Redirect short-links (routes/api.redirects.js). Staff-authored TARGETS,
  // but the response is only ever a Location header (or the branded
  // dead-link page, repo code) — no authored markup/JS executes, so no
  // origin-separation concern. Requested by Fred 2026-08-16 so short public
  // links can ride the landing host too.
  if (/^\/r\/[^/]+$/.test(p))          return isRead;
  // Booking + appointment self-management (2026-08-16 follow-up slice).
  // Repo code, no JWT-snatch driver — coherence + app-origin surface
  // reduction. See the block comment above for the full framing and for the
  // allowlist-beats-root-slug precedence rule these two entries rely on.
  // The shells make RELATIVE fetches (verified: book.html / manage.html build
  // every URL as '/api/...'), so they talk to whichever host served them —
  // nothing is host-pinned and no CORS preflight is introduced.
  if (BOOK_ROUTE_RE.test(p))           return isRead;
  if (API_BOOK_GET_RE.test(p))         return isRead;
  if (API_BOOK_POST_RE.test(p))        return m === 'POST';
  // The booking page's visit report (leads L3a, routes/booking.js): the page's
  // own POST, built relative like the rest. Under /api/book/ on purpose — a
  // brand's host on someone else's site already routes that prefix to the app.
  if (API_BOOK_VISIT_RE.test(p))       return m === 'POST';
  if (M_ROUTE_RE.test(p))              return isRead;
  if (p === '/api/manage-config')      return isRead;
  if (API_M_POST_RE.test(p))           return m === 'POST';
  if (API_M_GET_RE.test(p))            return isRead;
  // The front door's diagnostic route (routes/api.readonly.js, a session key
  // holding sql.ro): `scripts/frontDoor.js prove` asks it THROUGH the host it
  // proves, and a brand's host on someone else's site is a public host. Only
  // for a request the front door sent — a public host reached any other way
  // has nothing to prove and keeps the dead end. Exact path: the route's
  // siblings (/api/readonly/sql …) stay off every public host.
  if (p === FRONT_DOOR_DIAG)           return (isRead || m === 'POST') && frontDoor.isFromFrontDoor(req);
  // Video landing (2026-08-17). GET renders the page; the two beacon POSTs
  // are the page's own tracking calls (built relative in views/v.html, so
  // they land on whichever host served the page).
  //
  // NOT in isCredentialedPath, and it must STAY out — that function is
  // path-only by design, so listing /v/ here would noindex the bare
  // marketing URL, which is deliberately indexable.
  //
  // RESOLVED 2026-08-17 (Rider D): ?c= DID become a token (?ct=). The
  // earlier note here said to "move /v into the credentialed set" in that
  // slice — that instruction was wrong for the reason above. The correct fix
  // shipped instead: routes/videoLanding.js sets X-Robots-Tag itself when
  // ANY contact parameter is present, so the bare page stays indexable and
  // every contact-identified URL is noindex. Locked in
  // tests/videoLanding.actionUrl.test.js.
  if (V_ROUTE_RE.test(p))              return isRead;
  if (API_V_POST_RE.test(p))           return m === 'POST';
  // Task + decision action links (2026-08-17). ORDER MATTERS in this block:
  // '/d/:token/respond' ALSO matches D_VALUE_RE (":value" accepts the literal
  // word "respond"), so the POST rule must be tested BEFORE the value rule —
  // otherwise D_VALUE_RE returns isRead, which is false for POST, and the
  // only mutating route on /d/ gets denied on the landing host. Test-locked.
  if (T_ROUTE_RE.test(p))              return isRead;
  if (T_BADGE_RE.test(p))              return isRead;
  if (T_POST_RE.test(p))               return m === 'POST';
  if (D_POST_RE.test(p))               return m === 'POST';   // BEFORE D_VALUE_RE
  if (D_ROUTE_RE.test(p))              return isRead;
  if (D_VALUE_RE.test(p))              return isRead;
  // CTA links (2026-10-07) — the same ordering rule, the same reason.
  if (C_POST_RE.test(p))               return m === 'POST';   // BEFORE C_VALUE_RE
  if (C_ROUTE_RE.test(p))              return isRead;
  if (C_VALUE_RE.test(p))              return isRead;
  // Email unsubscribe (2026-10-30). The page GET and the RFC 8058 one-click
  // POST share a path; the form POST is tested first (see the block above).
  if (U_PREFS_RE.test(p))              return m === 'POST';   // BEFORE U_ROUTE_RE
  if (U_ROUTE_RE.test(p))              return isRead || m === 'POST';
  // The document-request page and its four routes (see DOCS_GET_RE).
  if (p === '/docReq')                 return isRead;
  if (DOCS_GET_RE.test(p))             return isRead;
  if (DOCS_POST_RE.test(p))            return m === 'POST';
  // Shared static assets the allowlisted pages load. theme.css is a HARD
  // dependency of yc-forms.css, not a nicety: the density/colour arc
  // tokenised that sheet, so with theme.css missing every var() in it is
  // invalid-at-computed-value-time and the external form renders with no
  // font, no surfaces, no borders — literally unstyled (observed on
  // 4lsg.com 2026-09-04; /theme.css was 302ing to the firm site because it
  // was never added here when the theme link landed in render.html). Repo
  // static CSS, no JS, no auth surface — same class as yc-forms.css.
  if (p === '/theme.css')              return isRead;
  if (p === '/css/yc-forms.css')       return isRead;
  if (p === '/js/yc-forms.js')         return isRead;
  // render.html's vendored Bootstrap CSS + SweetAlert2 (2026-11-10, moved off
  // cdn.jsdelivr.net). Exact paths, not a /vendor/ prefix: a version bump is
  // a new filename and must be allowed here on purpose.
  if (p === '/css/vendor/bootstrap-5.3.3.min.css')            return isRead;
  if (p === '/js/vendor/sweetalert2-11.26.25.all.min.js')     return isRead;
  if (p === '/favicon.ico')            return isRead;
  return false;
}

/**
 * On every NON-landing host (app.4lsg.com and any future host): the migrated
 * public GET surface. POSTs deliberately do NOT redirect — a 302 turns POST
 * into GET and drops the body, so /p/:slug submits and /api/ext keep working
 * on the app host through the transition (an already-open form finishes where
 * it started). GET navigations are what move.
 */
function isMigratedPath(req) {
  const p = req.path;
  if (p === '/p' || p === '/p/' || p.startsWith('/p/')) return true;
  if (F_ROUTE_RE.test(p)) return true;
  // ext-mode render only — the internal renderer (iframed by the shell /
  // formInbox, no ext=1) must keep serving on the app host.
  if (p === '/forms/render.html' && req.query && req.query.ext === '1') return true;
  // Booking + manage: the HTML ENTRY POINTS move; their XHR endpoints do NOT.
  // Same split as /f/:key (migrated) vs /api/ext/* (not). The shells fetch
  // relative URLs, so a shell served from the landing host already talks to
  // the landing host and one served from the app host already talks to the
  // app host — redirecting /api/book/* or /api/m/* would buy nothing but an
  // extra round trip per call, and POST /api/book/:slug must never meet a 302
  // (it would become a GET and drop the body). Global CORS here is
  // `origin:'*'` (server.js), so the hop would not actually BREAK a GET —
  // it is simply pointless. Keep the API on whichever host served the shell.
  if (BOOK_ROUTE_RE.test(p)) return true;
  if (M_ROUTE_RE.test(p)) return true;
  // Video landing (2026-08-17): the HTML entry point moves; the beacon POSTs
  // do NOT (same split as booking/manage — v.html builds its tracking URLs
  // relative, so a page served from the landing host already beacons to the
  // landing host, and a POST must never meet a 302). isMigratedPath is only
  // consulted under the GET/HEAD gate above, so this entry is read-only by
  // construction; test-locked anyway.
  if (V_ROUTE_RE.test(p)) return true;
  // Task + decision HTML entry points (2026-08-17). Deliberately NOT
  // T_BADGE_RE: /t/:token/status.svg is an <img> already embedded in sent
  // emails, and every open would pay a 302 forever for a 200-byte badge that
  // serves identically on both hosts. The POSTs are excluded by construction
  // (this function is only consulted under the GET/HEAD gate) — a 302 would
  // turn them into GETs and drop the note/value body.
  if (T_ROUTE_RE.test(p)) return true;
  if (D_ROUTE_RE.test(p)) return true;
  if (D_VALUE_RE.test(p)) return true;
  // CTA HTML entry points (2026-10-07). Without these, app.4lsg.com/c/<t>
  // would render staff-authored context_html on the JWT origin. The POST is
  // excluded by construction (GET/HEAD gate), as for /d/.
  if (C_ROUTE_RE.test(p)) return true;
  if (C_VALUE_RE.test(p)) return true;
  // Unsubscribe page (2026-10-30): the GET moves; both POSTs are excluded by
  // construction (GET/HEAD gate) — the one-click POST answers in place, 200,
  // on whichever host it reaches (RFC 8058: never a redirect).
  if (U_ROUTE_RE.test(p)) return true;
  return false;
}

// ─────────────────────────────────────────────────────────────
// Addresses (host_routes) — serve one row
// ─────────────────────────────────────────────────────────────

/**
 * Answer a request that matched an active host_routes row. Returns true when
 * the request was answered (or handed on with next()), false when the row's
 * target is not servable — a page that is missing or still a draft — so the
 * (or the row itself is malformed, having reached the table past the service)
 * — so the caller carries on as if the row were absent.
 *
 *   mode redirect → 302 to the target's canonical path on the primary public
 *                   host (/p/, /b/, /f/, /r/ + target), query intact. A
 *                   booking address adds its default ?src= when the visitor
 *                   brought none. Never give an EMBED a redirect-mode address:
 *                   the iframe would leave the origin its host page checks
 *                   messages against.
 *   mode serve    → page: the page itself (POST submits it, the /p/:slug
 *                   contract; the thank-you stays on this address).
 *                   booking: the widget shell with the view named in it
 *                   (lib/bookShell.js) — its /api/book/* calls are relative.
 *                   On the primary host they are on the allowlist; on a
 *                   secondary host the GETs are still 302'd to the primary
 *                   (step 1 below) and are read cross-origin under the global
 *                   CORS `*`, the POST is answered in place (ref/plans.md).
 *                   form, redirect: the platform's own /f/:key and /r/:slug
 *                   routes, by rewriting req.url — one implementation of the
 *                   renderer hand-off and of the click count.
 *
 * Robots: booking and form addresses are noindex like their canonical paths.
 * A page on a host other than the primary public host is noindex unless the
 * row is marked is_site (look-alike pages across domains).
 */
async function servePin(req, res, next, db, pin, groupPrimary, host) {
  if (!hostRouteService.isServable(pin)) return false;
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  const q = req.originalUrl.indexOf('?');
  const search = q >= 0 ? req.originalUrl.slice(q) : '';
  const canonical = hostRouteService.canonicalPath(pin);
  const notAllowed = (allow) => {
    res.status(405).set('Allow', allow).set('Cache-Control', 'no-store').type('text').send('Method Not Allowed');
    return true;
  };

  if (pin.mode === 'redirect') {
    if (!isRead) return notAllowed('GET, HEAD');
    let qs = search;
    if (pin.kind === 'booking' && pin.src_tag && req.query.src === undefined) {
      qs = (qs.length > 1 ? qs + '&' : '?') + 'src=' + encodeURIComponent(pin.src_tag);
    }
    res.set('Cache-Control', 'no-store');
    res.redirect(302, 'https://' + groupPrimary + canonical + qs);
    return true;
  }

  if (pin.kind === 'page') {
    if (!isRead && req.method !== 'POST') return notAllowed('GET, HEAD, POST');
    const page = await pageService.getPageBySlug(db, pin.target);
    if (!page || page.status !== 'live') return false;
    if (host !== groupPrimary && !pin.is_site) res.set('X-Robots-Tag', 'noindex, nofollow');
    if (req.method === 'POST') {
      if (!req.db) req.db = db;
      await handleSubmit(req, res, page);
      return true;
    }
    servePage(res, page);
    return true;
  }

  if (!isRead) return notAllowed('GET, HEAD');

  if (pin.kind === 'booking') {
    // The view named in the shell, then its own title, preview tags and its
    // brand's tab icon written into <head> (lib/shellMeta.js — never throws;
    // null = a view that is not active or could not be read: the shell as is).
    const shell = bookShell.renderPinned(pin.target, pin.src_tag);
    const branded = await require('../lib/shellMeta').book(req, db, pin.target, shell);   // lazy require (convention)
    res.status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .set('Cache-Control', 'no-cache')
      .set('X-Robots-Tag', 'noindex, nofollow')
      .send(branded == null ? shell : branded);
    return true;
  }

  // form | redirect — the platform's own route answers. (Express parsed
  // req.query from the original URL already; the query is kept on req.url for
  // anything downstream that reads the URL itself.)
  if (pin.kind === 'form') res.set('X-Robots-Tag', 'noindex, nofollow');
  req.url = canonical + search;
  next();
  return true;
}

// ─────────────────────────────────────────────────────────────
// Host-routing middleware (factory). It runs BEFORE the req.db-attaching
// middleware in server.js, so it asks lib/tenantDb for the request's
// tenant's pool itself — per request, never a pool captured at mount
// (tenancy T2). `getDb(req)` is a test seam for that lookup.
// ─────────────────────────────────────────────────────────────

function pageHostMiddleware({ readyWaitMs = HOSTS_READY_WAIT_MS, getDb = (req) => tenantDb.getDb(req.tenant), query } = {}) {
  if (typeof query === 'function') throw new TypeError('pageHostMiddleware no longer takes a pool: pass { getDb } or nothing');
  return async function pageHost(req, res, next) {
    let db;                // the request's tenant's pool, looked up on first need
    const dbOf = () => db || (db = getDb(req));
    try {
      const host = effectiveHost(req);

      // Cold start only: wait (bounded) for the first load of the host list.
      if (!publicHosts.isReady()) await hostsReady(readyWaitMs);

      // No effective host: nothing to route by — unless a candidate names a
      // portal host (the portal gate never rests on one header).
      // A candidate that names a LANDING host while the effective host reads as
      // none (mode off, 'x-original-host: :80') is still a landing request:
      // dead, never the app.
      if (!host && !portalHostOf(req)) {
        if (isLandingRequest(req, landingHosts())) return deadPage(res);
        return next();
      }

      // One reading of the host list for the whole request: both calls are
      // synchronous over the same cached rows.
      const lHosts = landingHosts();
      const canonicalize = publicHosts.redirectsToPrimary(host);
      // The primary of this host's own group — the firm's hosts, or its
      // brand's (hosts.brand_id). A host that is not public has none; the
      // firm's leads then (only the landing branch below reads it).
      const groupPrimary = publicHosts.primaryOfGroup(host) || lHosts[0];
      const isLanding = isLandingRequest(req, lHosts);

      // ── Portal host: the client portal and nothing else ───────────────
      // A request whose candidates name BOTH a portal host and a landing host
      // (mode off only: Host one, x-original-host the other) gets neither
      // surface — the landing allowlist would put authored pages on the
      // portal's origin.
      const portalHost = portalHostOf(req);
      if (portalHost) {
        if (isLanding) return portalNotFound(res);
        return servePortalHost(req, res, next, portalHost, lHosts);
      }

      if (!isLanding) {
        // ── Non-landing host (app.4lsg.com and any unregistered host) ─────
        // Authored page HTML NEVER serves here, at an address or not. This
        // branch used to serve any live host+path pin first, on any host that
        // had one — so any staff login could pin a page to the app host's '/'
        // and replace the shell on the origin holding every staff JWT.
        // Addresses bind to a public host at write (hostRouteService) and are
        // looked up only in the landing branch below; a row on a host that is
        // not (or no longer) a landing host is inert. Test-locked in
        // tests/pageLanding.originsep.test.js.
        //
        // Origin-separation redirects: send the migrated public surface to
        // the canonical landing host, full query string intact (case_id
        // credentials in live SMS links ride req.originalUrl). 302, not
        // 301: nothing may cache the mapping while it can still be
        // reverted by flipping landing_redirect to '0'.
        if (
          lHosts.length &&
          redirectsEnabled() &&
          (req.method === 'GET' || req.method === 'HEAD') &&
          isMigratedPath(req)
        ) {
          res.set('Cache-Control', 'no-store');
          return res.redirect(302, 'https://' + lHosts[0] + req.originalUrl);
        }
        return next();
      }

      // ── Landing host ──────────────────────────────────────────────────
      const allowed = landingAllowed(req);

      // 0. Addresses (host_routes): a host + path the firm bound to a page,
      //    a booking view, a form or a short link. BEFORE the canonical-host
      //    redirect, so a secondary landing host can serve its own addresses
      //    (acmeotherdomain.com/booknow). AFTER the allowlist decision: the
      //    allowlist is the platform's and always wins. A path whose first
      //    segment is one character is reserved (pageService.isReservedPath):
      //    refused at write, and never looked up here.
      //
      //    `host` is effectiveHost(), which a client can set (x-original-host)
      //    while front_door_mode is off, so the lookup is held to landing hosts: a row on any other host —
      //    an old one, or one whose host is no longer a public host — never serves.
      //    The lookup is a Map read while its cache is fresh (60 s).
      if (!allowed && lHosts.includes(host)) {
        const pinPath = pageService.normalizePath(req.path);   // null = the root
        if (!pageService.isReservedPath(pinPath)) {
          // (the lookup matches host and path case-insensitively)
          const pin = await hostRouteService.lookup(dbOf(), host, pinPath === null ? '' : pinPath);
          if (pin && await servePin(req, res, next, dbOf(), pin, groupPrimary, host)) return;
        }
      }

      // 1. Canonicalize. Secondary landing hosts (www today; a reclaimed
      //    `go` later) exist so the browser gets a real certificate on the
      //    name people actually type — NOT so links fragment across two
      //    origins. On a host whose `hosts` row has redirect_to_primary = 1,
      //    GET/HEAD move to the canonical host (the primary), query string
      //    intact; a public host with the flag off serves in place, under
      //    the same allowlist. POST is served in place: a 302 would turn it
      //    into a GET and drop the body (same reasoning as the app-host
      //    redirect above), and canonicalized navigation means a POST can
      //    only arrive here from a page loaded before the switch.
      //
      //    effectiveHost() — not the spoof-proof union — is correct here:
      //    this is a cosmetic/link-hygiene decision, not an access decision.
      //    A forged header can at worst cause one extra redirect hop; the
      //    gate above already ran on the union.
      if (canonicalize && (req.method === 'GET' || req.method === 'HEAD')) {
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, 'https://' + groupPrimary + req.originalUrl);
      }

      // 2. Allowlist → normal routing (f.js, pageLanding router, api.ext,
      //    express.static). Credentialed paths get the noindex header here so
      //    it covers the static renderer too.
      if (allowed) {
        if (isCredentialedPath(req.path)) {
          res.set('X-Robots-Tag', 'noindex, nofollow');
        }
        return next();
      }

      // 3. Root-path page slugs — the pretty URL (4lsg.com/mypage serves the
      //    live page with slug "mypage"; POST submits it, same contract as
      //    /p/:slug). Single segment only; SLUG_RE has no dot, so asset-ish
      //    names (favicon.ico) can never resolve as pages. A one-character
      //    segment is reserved and never resolves (isReservedPath).
      const seg = pageService.trimSlashes(req.path).toLowerCase();
      if (
        seg && !seg.includes('/') && pageService.SLUG_RE.test(seg) &&
        !pageService.isReservedPath(seg) &&
        (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST')
      ) {
        const page = await pageService.getPageBySlug(dbOf(), seg);
        if (page && page.status === 'live') {
          if (req.method === 'POST') {
            if (!req.db) req.db = dbOf();
            return await handleSubmit(req, res, page);
          }
          return servePage(res, page);
        }
      }

      // 4. Dead end — including '/', which replicates the registrar-level
      //    firm-site redirect this domain carried before the mapping. Never
      //    next(): nothing below this middleware may answer on this host.
      const to = req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST' ? await brandDeadUrl(req.db || dbOf(), host, req.path) : undefined;
      if (req.method === 'GET' || req.method === 'HEAD') return deadPage(res, { to });
      if (req.method === 'POST') return deadPage(res, { post: true, to });
      return res.status(405).set('Allow', 'GET, HEAD, POST').set('Cache-Control', 'no-store').type('text').send('Method Not Allowed');
    } catch (err) {
      console.error('[pages] host middleware error:', err);
      // No tenant to read the host list FOR (lib/tenant currentOrOnly: no
      // ambient, and more than one tenant): whether this is a landing request
      // cannot be known, so the fail-open below would be a guess. The request
      // ends in the error middleware — a 500, never the app, never a page.
      if (err && err.code === 'NO_TENANT') return next(err);
      // Fail-open ONLY off the landing boundary: on a landing request a
      // thrown error must not fall through to the full app surface.
      try {
        if (isLandingRequest(req, landingHosts())) return deadPage(res);
      } catch (_) { /* fall through */ }
      // A portal request fails closed too: a 404, never the app.
      try {
        if (portalHostOf(req)) return res.headersSent ? undefined : portalNotFound(res);
      } catch (_) { /* fall through */ }
      return next(); // never take the app down over a landing page
    }
  };
}

router.pageHostMiddleware = pageHostMiddleware;

// Test-only export. tests/pageLanding.landingAssets.test.js scans every HTML
// file the landing host serves and asserts each absolute subresource it
// references passes this predicate — the guard that would have caught
// /theme.css. Nothing in the app calls it through the router object; the
// middleware closes over the function directly.
router._landingAllowed = landingAllowed;
// Test-only, same purpose: tests/pageLanding.portalAssets.test.js holds every
// same-origin URL the portal's own files reference against this predicate.
router._portalAllowed = portalAllowed;

module.exports = router;