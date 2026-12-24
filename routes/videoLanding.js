// routes/videoLanding.js
//
/**
 * Video Landing Route
 * routes/videoLanding.js
 *
 * Public-facing endpoints (no auth):
 *   GET  /v/:slug                      — landing page (HTML)
 *   POST /api/v/:slug/track            — { viewId, token, event, watchSeconds?, completionPct? }
 *   POST /api/v/:slug/cta-click        — { viewId, token, label }
 *
 * Slug resolution order on GET:
 *   1. canonical (`videos.slug`)
 *   2. alias    (`video_slug_aliases.slug` → joins to videos)
 * Both lookups require `is_published = 1`. Alias hits serve in place — no
 * redirect to canonical. The canonical slug IS still passed to the inline
 * tracking script so the POST endpoints don't require a second alias lookup.
 *
 * View row is recorded ONLY after access checks pass (so 404s don't pollute
 * the log). Tracking-endpoint failures don't block rendering.
 *
 * The POSTs need the view's track_token, handed to the page that opened the
 * view. View ids are sequential, so the id alone let anyone report on any view.
 * A wrong token is a 404, the same as a view that does not exist.
 *
 * The HTML template lives in views/ (not public/) so the static middleware
 * and the /:page catch-all in server.js don't accidentally serve the
 * unsubstituted template at /v.html or /v.
 *
 * Origin (2026-08-17 slice): this surface serves on the LANDING host
 * (routes/pageLanding.js allowlist — V_ROUTE_RE / API_V_POST_RE) and the app
 * host 302s GET /v/* there when landing_redirect='1'. This one is a SECURITY
 * migration, not the booking-style coherence move: title/description/actions
 * are staff-authored and rendered into HTML, which is the content class
 * origin separation exists for. og:url pins to the primary public host (see below).
 * Deliberately NOT in isCredentialedPath: these pages are marketing surface
 * built to be shared, and the query-aware decision is made in the route below.
 */

const express      = require('express');
const fs           = require('fs');
const path         = require('path');
const videoService = require('../services/videoService');
const { makeLimiter, getClientIp } = require('../lib/rateLimiter');
const { PUBLIC_TOKEN_RE } = require('../lib/token');
const { pageBrand, identity } = require('../lib/pageBrand');

// ── Whose page (lib/pageBrand) ───────────────────────────────────────────────
// A video has no brand of its own. The page is the brand's whose address
// served it, else the brand of the case the view is about (?ca=, or the
// contact's one case), else the firm's. The firm's head icons and header are
// the two blocks views/v.html always carried, byte for byte (pinned by hash in
// tests/pageBrand.test.js); a brand's are
// built from its row — its favicon (none when it has none: never the firm's
// icon on a brand's page), its logo linking to its site (its name as text when
// it has no logo; no link when it has no site). A brand's two CSS rules ride
// in its head block, so the firm's page carries not one byte for brands.
// The logo gets a DEFINITE height: an SVG with a viewBox and no width/height
// has no size of its own and renders 0x0 under width:auto + height:auto
// (the first brand's logo did, in Chromium, 2026-12-21).
const BRAND_STYLE = `    <style>
      .vid-header img.brand-logo { height: 88px; width: auto; max-width: 200px; object-fit: contain; }
      .vid-header .brand-name { font-size: 1.25rem; font-weight: 600; line-height: 1.3; color: inherit; text-decoration: none; overflow-wrap: anywhere; }
    </style>`;
const FIRM_HEAD_ICONS = `    <link rel="icon" type="image/png" sizes="32x32" href="https://legalsolutions.group/assets/favicon-32.png">
    <link rel="icon" type="image/png" sizes="192x192" href="https://legalsolutions.group/assets/favicon-192.png">
    <link rel="apple-touch-icon" sizes="180x180" href="https://legalsolutions.group/assets/favicon-180.png">`;
const FIRM_HEADER_HTML = `    <a href="https://legalsolutions.group/" target="_blank" rel="noopener">
      <img src="https://legalsolutions.group/assets/lsg-logo.webp"
           alt="Legal Solutions Group" width="200" height="88">
    </a>`;

function headIconsFor(brand) {
  // The firm blocks above are 4LSG's own icons, logo and site: the implicit
  // tenant only (lib/tenantDefaults.js). Another tenant's unbranded page gets
  // none — never another firm's logo.
  if (!brand) return require('../lib/tenantDefaults').implicitOnly(FIRM_HEAD_ICONS, 'video page firm icons') || '';
  const b = identity(brand);
  return (b.favicon_url ? `    <link rel="icon" href="${htmlEscape(b.favicon_url)}">\n` : '') + BRAND_STYLE;
}
function headerFor(brand) {
  if (!brand) return require('../lib/tenantDefaults').implicitOnly(FIRM_HEADER_HTML, 'video page firm header') || '';
  const b = identity(brand);
  const link = (inner, cls = '') => (b.site_url
    ? `<a${cls} href="${htmlEscape(b.site_url)}" target="_blank" rel="noopener">${inner}</a>`
    : (cls ? `<span${cls}>${inner}</span>` : inner));
  return '    ' + (b.logo_url
    ? link(`<img class="brand-logo" src="${htmlEscape(b.logo_url)}" alt="${htmlEscape(b.name)}">`)
    : link(htmlEscape(b.name), ' class="brand-name"'));
}
/**
 * The address og:url and the canonical name: the brand's public address (its own, else its primary public host), else the firm's.
 * '' when there is none at all (a tenant with no public host and no app_url — TENANT_SETTING_MISSING,
 * lib/tenantDefaults.js): the page still renders, its canonical is the path alone.
 */
function landingBaseFor(brand) {
  const fc = require('../lib/firmConfig');
  try {
    if (!brand) return fc.publicUrl();
    return identity(brand).public_url || fc.publicUrlFor(brand.id);
  } catch (err) {
    if (err && err.code === 'TENANT_SETTING_MISSING') return '';
    throw err;
  }
}

// lib/caseId.js: base32 today, base64url for legacy ids. The lookup decides.
const CASE_PARAM_RE = /^[A-Za-z0-9_-]{1,20}$/;

// A case lookup that fails costs the view its case, never the viewer the page.
async function orNull(lookup) {
  try {
    return await lookup();
  } catch (err) {
    console.error('[GET /v/:slug] case lookup failed:', err);
    return null;
  }
}

const router = express.Router();

// ─────────────────────────────────────────────────────────────
// Rate limits (2026-08-17). This route had NONE — and GET /v/:slug is an
// unauthenticated WRITE (slug lookup + optional contact lookup + an INSERT
// into video_views + a related-videos query per hit), so it needs a ceiling
// more than a read-only shell does. POSTs additionally feed recordCtaClick's
// unbounded JSON_ARRAY_APPEND on video_views.cta_clicks — the limiter is
// what bounds that column's growth per IP.
//
// Sizing, against 30 days of real traffic (video_views, 2026-08-17): 16
// views total, 13 unique IPs, max 2 views per IP per HOUR. The GET limit
// below matches the booking/manage read limit (30/min/IP) — >800× the
// observed per-IP peak, so carrier-grade-NAT false positives are a
// non-issue at this firm's scale. The POST limit must clear a legitimate
// playback session: v.html beacons progress every ~10 s → 6/min per playing
// video, plus play/complete/CTA events; 30/min covers several concurrent
// tabs behind one IP with headroom.
//
// getClientIp comes from lib/rateLimiter (LAST XFF element — the
// GFE-appended peer). The removed private copy here took the FIRST element,
// which is client-supplied on this chain (see lib/rateLimiter's doc block):
// fine for logging honest traffic, a bypass as a limiter key, and it also
// made hashIp-based view dedup/analytics spoofable. Behavior note: ip_hash
// values for the same client CHANGE at this deploy (different input string)
// — per-IP analytics continuity resets, accepted.
// ─────────────────────────────────────────────────────────────
const readLimited = makeLimiter(60 * 1000, 30); // GET  /v/:slug
const postLimited = makeLimiter(60 * 1000, 30); // POST track + cta-click (shared)

const TEMPLATE_PATH = path.join(__dirname, '..', 'views', 'v.html');
let TEMPLATE_CACHE = null;

function getTemplate() {
  if (TEMPLATE_CACHE != null) return TEMPLATE_CACHE;
  TEMPLATE_CACHE = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  return TEMPLATE_CACHE;
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function htmlEscape(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// getClientIp: imported from lib/rateLimiter (last-XFF). The private
// first-XFF copy that lived here until 2026-08-17 is gone — see the limiter
// block above for why first-element resolution was wrong for both keying
// and hashIp.

/**
 * Render the action button row.
 *
 * v2: 'signed_action' | 'chatbot' | 'comments' will be added here — do not
 * enumerate types in the landing route or the admin UI in a way that
 * requires editing both sides to add a new type. Future types should be
 * additive switch cases here and additive form options in the admin UI.
 *
 * Unknown types are skipped silently.
 */
function renderActions(actions, contactToken, viewCase = {}) {
  if (!Array.isArray(actions) || !actions.length) return '';
  // {{c}} / {{ct}} substitute the contact's TOKEN (contacts.contact_token) as
  // of 2026-08-17, not the raw contact_id it used to emit.
  //
  // This fixes a latent bug as much as it tightens security: the canonical
  // use case for an action URL is a booking link, and routes/booking.js
  // resolves its own ?c= against contact_token with PUBLIC_TOKEN_RE — so
  // the old raw-integer substitution produced booking links that could never
  // resolve. Zero videos have actions configured (verified live 2026-08-17),
  // so there is nothing to migrate and no back-compat to keep.
  //
  // Empty when the visitor arrived without a token: an action URL then simply
  // carries an empty ?c=, which downstream treats as anonymous — the same
  // thing it did for an unknown contact before.
  const cVal = contactToken != null ? String(contactToken) : '';
  // {{ca}} is a case id, the key to /docReq, so only a certain case is printed.
  const caVal = viewCase.certain && viewCase.caseId != null ? String(viewCase.caseId) : '';
  const out = [];
  for (const a of actions) {
    switch (a?.type) {
      case 'url': {
        // A button that needs a case and has none would be a dead link, and a
        // guess could send a client's documents to the wrong case: no button.
        if (/\{\{ca\}\}/.test(String(a.config?.url || '')) && !caVal) break;
        const rawUrl = String(a.config?.url || '').replace(/\{\{ct\}\}/g, cVal)
                                                  .replace(/\{\{ca\}\}/g, encodeURIComponent(caVal))
                                                  .replace(/\{\{c\}\}/g, cVal);
        // Scheme allowlist — the authoritative gate (2026-08-17 XSS fix).
        // htmlEscape below prevents attribute breakout but not a javascript:
        // scheme; validateActions rejects these on write, so anything caught
        // here predates the gate or was written DB-direct. Skip the button
        // silently — same contract as unknown types — an inert button would
        // just look broken.
        if (!videoService.isSafeActionUrl(rawUrl)) {
          console.warn('[videoLanding] skipped action with disallowed URL scheme:',
            JSON.stringify(String(a.config?.url || '').slice(0, 120)));
          break;
        }
        const styleRaw = a.config?.style;
        const style = (styleRaw === 'primary' || styleRaw === 'secondary' || styleRaw === 'ghost')
          ? styleRaw
          : 'primary';
        const label = a.label || 'Open';
        out.push(
          `<a class="vid-btn vid-btn-${style}" `
          + `href="${htmlEscape(rawUrl)}" `
          + `target="_blank" rel="noopener">${htmlEscape(label)}</a>`,
        );
        break;
      }
      // future types: skip silently
    }
  }
  return out.join('');
}

/**
 * Render the related-videos section. Returns an empty string when there are
 * no related videos — the template's {{RELATED_HTML}} substitution then
 * becomes empty, and the page just doesn't show the section.
 *
 * Each card carries what the viewer arrived with, so it follows across
 * navigations: ?ct= for a token viewer, plus ?ca= when the link named a case.
 * A guessed case isn't carried: it would turn a guess into a claim on the next
 * page.
 */
function renderRelated(relatedVideos, contactToken, linkCaseId) {
  if (!Array.isArray(relatedVideos) || !relatedVideos.length) return '';
  const params = new URLSearchParams();
  if (contactToken != null) params.set('ct', String(contactToken));
  if (linkCaseId != null) params.set('ca', String(linkCaseId));
  const cParam = params.size ? '?' + params.toString() : '';

  const cards = relatedVideos.map(v => {
    const href  = '/v/' + encodeURIComponent(v.slug) + cParam;
    const title = htmlEscape(v.title || '');
    const poster = v.gcs_poster_url
      ? `<img src="${htmlEscape(v.gcs_poster_url)}" alt="" loading="lazy">`
      : '<div class="related-no-poster"></div>';
    return `<a class="related-card" href="${htmlEscape(href)}">`
         +    `<div class="related-thumb">${poster}</div>`
         +    `<div class="related-title">${title}</div>`
         + `</a>`;
  }).join('');

  return `<section class="related-videos">`
       +   `<h2 class="related-heading">More videos</h2>`
       +   `<div class="related-grid">${cards}</div>`
       + `</section>`;
}

// ─────────────────────────────────────────────────────────────
// GET /v/:slug
// ─────────────────────────────────────────────────────────────

router.get('/v/:slug', async (req, res) => {
  try {
    if (readLimited(getClientIp(req))) {
      return res.status(429).type('text/plain').send('Too many requests');
    }

    // ── Robots: noindex ANY contact-identified URL (2026-08-17, Rider D) ────
    //
    // The bare /v/:slug stays indexable — it is marketing surface with OG
    // tags built for sharing, and that decision is unchanged. But a URL
    // carrying a contact parameter must never enter an index:
    //
    //   ?ct= is a 32-hex BEARER. Since it is contacts.contact_token, the same
    //        token routes/booking.js resolves, an indexed ?ct= URL would hand
    //        a stranger both this contact's contact_only videos AND their
    //        booking prefill identity.
    //   ?ca= is a case id, the key to /docReq. It must not rank either.
    //   ?c=  is retired and grants nothing, but a ?c= URL still shows which
    //        contact was sent the link, so it gets the same treatment.
    //
    // Keyed on PRESENCE, not validity: a malformed token must not become
    // indexable, and the header must never leak whether a token resolved.
    //
    // Deliberately NOT done via pageLanding's isCredentialedPath: that
    // function is path-only BY DESIGN (query never widens access), so putting
    // /v/ in it would noindex the bare marketing URL too. The query-aware
    // decision belongs in the route that owns the query semantics. Narrowing
    // on a query is safe in a way that widening on one is not.
    if (req.query.ct != null || req.query.ca != null || req.query.c != null) {
      res.set('X-Robots-Tag', 'noindex, nofollow');
    }

    // canonical first, then alias — both gated to published.
    const video = await videoService.getVideoBySlug(req.db, req.params.slug, {
      mustBePublished: true,
    });
    if (!video) return res.status(404).type('text/plain').send('Not found');

    // ── Resolve the viewer ──
    //
    // ?ct=<contacts.contact_token> is a 32-hex bearer — the same per-contact
    // token booking uses. It is unguessable, so it is the ONLY thing that may
    // satisfy the contact_only gate or fire a video.* event.
    //
    // ?ca=<cases.case_id> says which case. Beside a token it only counts when
    // that contact is on the case (resolveViewCase), so a client can't point a
    // view at someone else's. Alone it means the case's Primary: a case id is
    // 40 random bits and already the key to /docReq, so holding one is real
    // evidence, but it is not the token, so it opens no contact_only video and
    // fires nothing.
    //
    // ?ct= wins outright. A token that misses doesn't fall through to ?ca=,
    // which would hand an attacker a downgrade path. An EMPTY ?ct= is absent:
    // that's what a send leaves when the token lookup failed.
    //
    // ?c=<contact_id> was retired 2026-11-01: a sequential integer anyone can
    // type. Links still in inboxes keep working and open anonymously.
    let contactId    = null;
    let contactToken = null;          // non-null ⇒ credentialed, gate may pass
    let viewCase     = { caseId: null, certain: false, fromLink: false };
    const rawCt   = req.query.ct;
    const hasCt   = rawCt != null && rawCt !== '';
    const caParam = typeof req.query.ca === 'string' && CASE_PARAM_RE.test(req.query.ca)
      ? req.query.ca : null;
    if (typeof rawCt === 'string' && PUBLIC_TOKEN_RE.test(rawCt)) {
      const [c] = await req.db.query(
        'SELECT contact_id, contact_token FROM contacts WHERE contact_token = ? LIMIT 1',
        [rawCt],
      );
      if (c.length) {
        contactId    = c[0].contact_id;
        contactToken = c[0].contact_token;
        viewCase     = await orNull(() => videoService.resolveViewCase(req.db, contactId, caParam)) || viewCase;
      }
    } else if (!hasCt && caParam) {
      const primary = await orNull(() => videoService.primaryOfCase(req.db, caParam));
      if (primary) {
        contactId = primary.contactId;
        viewCase  = { caseId: primary.caseId, certain: true, fromLink: true };
      }
    }

    // Gate: contact_only requires a TOKEN-resolved contact. A ?ca= alone is
    // deliberately not enough.
    if (video.access_level === 'contact_only' && contactToken == null) {
      return res.status(404).type('text/plain').send('Not found');
    }

    // ── Record the view (post-access-check). Tracking failures must not
    //    break rendering — log and continue with an empty viewId so the
    //    inline script no-ops.
    //    HEAD is a link checker asking whether the URL works: nobody saw the
    //    page, so it records nothing (Express routes HEAD through this GET).
    let viewId = '';
    let trackToken = '';
    if (req.method !== 'HEAD') {
      try {
        const ipHash    = videoService.hashIp(getClientIp(req));
        const userAgent = (req.headers['user-agent'] || '').slice(0, 255);
        const r = await videoService.recordView(req.db, {
          videoId:   video.id,
          contactId,
          ipHash,
          userAgent,
          contactVerified: contactToken != null,
          caseId:          viewCase.caseId,
        });
        if (r && r.viewId != null) {
          viewId     = String(r.viewId);
          trackToken = r.trackToken;
        }
      } catch (err) {
        console.error('[GET /v/:slug] recordView failed:', err);
      }
    }

    // ── Resolve related videos (hand-picked + tag auto-fill). Failures
    //    again degrade gracefully.
    let relatedHtml = '';
    try {
      const related = await videoService.getRelatedVideos(req.db, video.id, {
        autoFill:   true,
        limit:      3,
        publicOnly: contactToken == null,
      });
      relatedHtml = renderRelated(related, contactToken, viewCase.fromLink ? viewCase.caseId : null);
    } catch (err) {
      console.error('[GET /v/:slug] getRelatedVideos failed:', err);
    }

    const actions     = video.actions; // already hydrated by service
    const description = video.description || '';

    // Use the canonical slug for og:url and the in-page tracker — even if the
    // request hit an alias. Host: pin to the canonical LANDING host when one
    // is configured (2026-08-17 slice) rather than echoing req.get('host') —
    // og:url is the URL social scrapers canonicalize to, and it must be the
    // public host even when this render happens on the app host (the
    // landing_redirect='0' revert state; www never renders here — the host
    // router 302s secondary landing hosts to the apex before routing).
    // {{LANDING_URL}} feeds ONLY the og:url meta; the tracker URLs in
    // views/v.html are relative and follow whichever host served the page.
    const brand = await pageBrand(req, req.db, { caseId: viewCase.certain ? viewCase.caseId : null });
    const landingUrl = landingBaseFor(brand) + '/v/' + video.slug;

    // Single-line, escaped — for meta-tag content="" attributes.
    const descMeta = htmlEscape(description.replace(/\s*\n+\s*/g, ' '));
    // Body version — escaped first, then \n → <br>.
    const descBody = htmlEscape(description).replace(/\n/g, '<br>');

    const replacements = {
      '{{TITLE}}':            htmlEscape(video.title),
      '{{DESCRIPTION}}':      descMeta,
      '{{DESCRIPTION_BODY}}': descBody,
      '{{POSTER_URL}}':       htmlEscape(video.gcs_poster_url || ''),
      '{{VIDEO_URL}}':        htmlEscape(video.gcs_video_url),
      '{{LANDING_URL}}':      htmlEscape(landingUrl),
      '{{ACTIONS_HTML}}':     renderActions(actions, contactToken, viewCase),
      '{{OG_TYPE}}':          'video.other',
      '{{TWITTER_CARD}}':     'summary_large_image',
      '{{VIEW_ID}}':          htmlEscape(viewId),
      '{{TRACK_TOKEN}}':      htmlEscape(trackToken),
      '{{CANONICAL_SLUG}}':   htmlEscape(video.slug),
      '{{RELATED_HTML}}':     relatedHtml,
      '{{HEAD_ICONS}}':       headIconsFor(brand),
      '{{HEADER_HTML}}':      headerFor(brand),
    };

    let html = getTemplate();

    // If no poster, strip og:image and twitter:image meta lines entirely.
    if (!video.gcs_poster_url) {
      html = html.replace(/[ \t]*<meta property="og:image"[^>]*>\n?/g, '');
      html = html.replace(/[ \t]*<meta name="twitter:image"[^>]*>\n?/g, '');
    }

    for (const [k, v] of Object.entries(replacements)) {
      html = html.split(k).join(v);
    }

    res
      .set('Content-Type', 'text/html; charset=utf-8')
      // The URL holds the token and the case id; a button must not pass them on.
      .set('Referrer-Policy', 'no-referrer')
      // Don't let proxies/CDNs cache this — it holds the view's track_token,
      // and action URLs vary by viewer.
      .set('Cache-Control', 'private, no-cache, no-store, must-revalidate')
      .send(html);

  } catch (err) {
    console.error('[GET /v/:slug]', err);
    res.status(500).type('text/plain').send('Internal error');
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/v/:slug/track  — { viewId, token, event, watchSeconds?, completionPct? }
// ─────────────────────────────────────────────────────────────

const TRACK_EVENTS = new Set(['play', 'progress', 'complete']);

router.post('/api/v/:slug/track', async (req, res) => {
  try {
    if (postLimited(getClientIp(req))) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    const body = req.body || {};
    const { viewId, token, event, watchSeconds, completionPct } = body;

    // Validate event.
    if (!TRACK_EVENTS.has(event)) {
      return res.status(400).json({
        error: 'event must be one of: play, progress, complete',
      });
    }

    // Validate viewId — accept JSON number or numeric string.
    const vidNum = Number(viewId);
    if (!Number.isInteger(vidNum) || vidNum <= 0) {
      return res.status(400).json({ error: 'viewId must be a positive integer' });
    }

    // Validate progress payload.
    if (event === 'progress' || event === 'complete') {
      if (typeof watchSeconds !== 'number' || typeof completionPct !== 'number') {
        return res.status(400).json({
          error: `${event} requires numeric watchSeconds and completionPct`,
        });
      }
    }

    // Resolve slug → video (handles aliases too — even though our own client
    // sends the canonical slug, accept either).
    const video = await videoService.getVideoBySlug(req.db, req.params.slug, {
      mustBePublished: true,
    });
    if (!video) return res.status(404).json({ error: 'Not found' });

    // The view must belong to this video and the caller must hold its token.
    if (!await videoService.checkTrackToken(req.db, { viewId: vidNum, videoId: video.id, token })) {
      return res.status(404).json({ error: 'Not found' });
    }

    if (event === 'play') {
      await videoService.recordPlayed(req.db, {
        viewId:  vidNum,
        videoId: video.id,
      });
    } else {
      // 'complete' is the player reaching the end, which dragging the bar does
      // too, so it proves nothing by itself: it is the last progress report.
      await videoService.recordProgress(req.db, {
        viewId:        vidNum,
        videoId:       video.id,
        watchSeconds,
        completionPct,
      });
    }

    return res.status(204).end();
  } catch (err) {
    console.error('[POST /api/v/:slug/track]', err);
    return res.status(500).json({ error: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/v/:slug/cta-click  — { viewId, token, label }
// ─────────────────────────────────────────────────────────────

router.post('/api/v/:slug/cta-click', async (req, res) => {
  try {
    if (postLimited(getClientIp(req))) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    const body = req.body || {};
    const { viewId, token, label } = body;

    const vidNum = Number(viewId);
    if (!Number.isInteger(vidNum) || vidNum <= 0) {
      return res.status(400).json({ error: 'viewId must be a positive integer' });
    }
    if (typeof label !== 'string' || !label.trim()) {
      return res.status(400).json({ error: 'label is required' });
    }

    const video = await videoService.getVideoBySlug(req.db, req.params.slug, {
      mustBePublished: true,
    });
    if (!video) return res.status(404).json({ error: 'Not found' });

    if (!await videoService.checkTrackToken(req.db, { viewId: vidNum, videoId: video.id, token })) {
      return res.status(404).json({ error: 'Not found' });
    }

    await videoService.recordCtaClick(req.db, {
      viewId:  vidNum,
      videoId: video.id,
      label:   label.slice(0, 200),
      actions: video.actions,
    });

    return res.status(204).end();
  } catch (err) {
    console.error('[POST /api/v/:slug/cta-click]', err);
    return res.status(500).json({ error: 'Internal error' });
  }
});

router._test = { landingBaseFor };   // tests/tenantDefaults.fixes.test.js
module.exports = router;