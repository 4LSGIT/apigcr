// Origin separation (2026-08-16) — routes/pageLanding.js host router.
//
// Drives a live express app assembled in server.js order (host middleware →
// static stand-ins → /:page catch-all stand-in → req.db → routers). Hosts are
// spoofed via the x-original-host header — undici's fetch forbids setting
// Host directly, and effectiveHost() consults x-original-host FIRST, so this
// exercises the exact production resolution seam.
//
// Locks:
//   - Landing host serves EXACTLY the allowlist; /login, /api/firm-data,
//     the shell, and arbitrary static pages are dead-ended (firm-site 302).
//   - Root-slug pages serve/submit on the landing host; drafts don't.
//   - A page whose HTML contains <script> serves VERBATIM on the landing
//     host — pages stay ungated (Fred's ruling; do not "fix" this).
//   - App host 302s GET /p/*, /f/*, and ext-mode render to the landing host
//     WITH the query string intact; POSTs and internal render do NOT move.
//   - landing_redirect='0' and no public host restore pre-slice
//     behavior exactly.
//   - Credentialed landing paths carry X-Robots-Tag noindex; pages don't.
//
// 2026-08-16 follow-up slice (booking + manage on the landing host):
//   - The booking + manage public surface serves on the landing host;
//     POST /api/contacts/:id/booking-link (jwtOrApiKey) still does NOT.
//   - App host 302s GET /book/*, /b/*, /m, /m/* — but NOT their XHR
//     endpoints, and never a POST.
//   - Allowlist BEATS root-slug pages: a live page slugged "m" cannot shadow
//     /m/:token. Bare /book is NOT allowlisted, so a page slugged "book"
//     still serves at 4lsg.com/book.
//   - The whole booking/manage set carries noindex; /api/manage-config
//     deliberately does not.
//   - No response cookie anywhere in the codebase (a Domain=.4lsg.com cookie
//     would bridge the origins this slice separates).
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const hostRouteService = require('../services/hostRouteService');

const FIRM = 'https://firm-site.example';

// ── fake db: pages table only ──────────────────────────────────────────────
const PAGES = {
  mypage: {
    id: 1, slug: 'mypage', host: null, path: null, status: 'live',
    hook_slug: null, thankyou_url: null,
    html: '<h1>MYPAGE</h1><script>window.__x=1<\/script>',
  },
  draftpage: {
    id: 2, slug: 'draftpage', host: null, path: null, status: 'draft',
    hook_slug: null, thankyou_url: null, html: '<h1>DRAFT</h1>',
  },
  // Collision fixtures for the allowlist-vs-root-slug precedence lock.
  m: {
    id: 3, slug: 'm', host: null, path: null, status: 'live',
    hook_slug: null, thankyou_url: null, html: '<h1>PAGE_SLUG_M</h1>',
  },
  book: {
    id: 4, slug: 'book', host: null, path: null, status: 'live',
    hook_slug: null, thankyou_url: null, html: '<h1>PAGE_SLUG_BOOK</h1>',
  },
  v: {
    id: 5, slug: 'v', host: null, path: null, status: 'live',
    hook_slug: null, thankyou_url: null, html: '<h1>PAGE_SLUG_V</h1>',
  },
};

// ADDRESSES (host_routes rows — services/hostRouteService.js). Before
// hosts-routes S2 a page carried its own host + path (pages.host / pages.path);
// the non-landing branch once served such a pin on ANY host (P0 #2 of the
// 2026-10-21 arc review). The app-host rows below are that attack shape:
// hostRouteService refuses them at write, and the middleware must not serve
// them even if a row like this exists. `path` '' is the host root.
const R = (id, host, path, kind, target, extra = {}) =>
  ({ id, host, path, kind, target, mode: 'serve', src_tag: null, is_site: 0, active: 1, ...extra });
const ROUTES = [
  R(20, '4lsg.com', '/pinned-page', 'page', 'pin-landing'),
  R(21, 'app.4lsg.com', '', 'page', 'pin-app-root'),
  R(22, 'app.4lsg.com', '/login', 'page', 'pin-app-login'),
  R(23, 'offers.example.com', '', 'page', 'pin-unregistered'),
  // Reserved rows that reached the table past the write check (S1): a
  // one-character FIRST segment never serves.
  R(24, '4lsg.com', '/x', 'page', 'pin-reserved-x'),
  R(25, '4lsg.com', '/x/offer', 'page', 'pin-reserved-deep'),
  R(26, '4lsg.com', '/xy/z', 'page', 'pin-two-char'),
  // One of each kind and mode.
  R(30, '4lsg.com', '/booknow', 'booking', 'bk-consult', { src_tag: 'ads' }),
  R(31, '4lsg.com', '/book-plain', 'booking', 'bk-consult'),
  R(32, '4lsg.com', '/apply', 'form', 'intake_form'),
  R(33, '4lsg.com', '/pay', 'redirect', 'payment'),
  R(34, '4lsg.com', '/go/offer', 'page', 'pin-landing', { mode: 'redirect' }),
  R(35, '4lsg.com', '/go/book', 'booking', 'bk-consult', { mode: 'redirect', src_tag: 'ads' }),
  R(36, '4lsg.com', '/go/form', 'form', 'intake_form', { mode: 'redirect' }),
  R(37, '4lsg.com', '/draft-addr', 'page', 'draftpage'),
  R(38, '4lsg.com', '/gone-addr', 'page', 'no-such-page'),
  R(39, '4lsg.com', '/shadowed', 'page', 'pin-landing'),          // an address beats the root slug "shadowed"
  R(40, '4lsg.com', '/b/hijack', 'page', 'pin-landing'),          // allowlisted address: the allowlist wins
  // Malformed rows that reached the table past the service: never served.
  R(41, '4lsg.com', '/bad-kind', 'video', 'welcome'),
  R(42, '4lsg.com', '/bad-form', 'form', '..'),
  R(43, '4lsg.com', '/bad-link', 'redirect', '..'),
  R(44, '4lsg.com', '/bad-mode', 'page', 'pin-landing', { mode: 'proxy' }),
  R(45, '4lsg.com', '/bad-book', 'booking', 'a"><script>'),
  // A secondary landing host with its own addresses (go.4lsg.com joins
  // the public hosts inside withGo).
  R(50, 'go.4lsg.com', '', 'page', 'pin-go-site', { is_site: 1 }),
  R(51, 'go.4lsg.com', '/offer', 'page', 'pin-landing'),
  R(52, 'go.4lsg.com', '/booknow', 'booking', 'bk-consult'),
  R(53, 'go.4lsg.com', '/go', 'page', 'pin-landing', { mode: 'redirect' }),
  R(54, 'go.4lsg.com', '/apply', 'form', 'intake_form'),
];
for (const [slug, marker] of [
  ['pin-landing', 'PIN_LANDING'], ['pin-app-root', 'PIN_APP_ROOT'], ['pin-app-login', 'PIN_APP_LOGIN'],
  ['pin-unregistered', 'PIN_UNREGISTERED'], ['pin-reserved-x', 'PIN_RESERVED_X'],
  ['pin-reserved-deep', 'PIN_RESERVED_DEEP'], ['pin-two-char', 'PIN_TWO_CHAR'], ['pin-go-site', 'PIN_GO_SITE'], ['shadowed', 'ROOT_SLUG_SHADOWED'],
]) {
  PAGES[slug] = { id: 100 + Object.keys(PAGES).length, slug, host: null, path: null, status: 'live',
    hook_slug: null, thankyou_url: null, html: `<h1>${marker}</h1>` };
}

// brands rows the middleware may read (a branded host's dead ends); none by default
const BRANDS = { rows: {}, fail: false };

const db = {
  query: jest.fn(async (sql, params) => {
    if (/FROM host_routes WHERE active = 1/i.test(sql)) return [ROUTES.filter(r => r.active)];
    if (/FROM brands WHERE id = \?/i.test(sql)) {
      if (BRANDS.fail) throw new Error('brands unreadable');
      const row = BRANDS.rows[Number(params[0])];
      return [row ? [row] : []];
    }
    if (/FROM pages WHERE slug = \?/i.test(sql)) {
      const row = PAGES[String(params[0])];
      return [row ? [row] : []];
    }
    return [[]];
  }),
};

// ── app assembled in server.js order ───────────────────────────────────────
let server, base;
const pageLanding = require('../routes/pageLanding');

beforeAll((done) => {
  seedPublicHosts('4lsg.com');
  process.env.LANDING_REDIRECT = '1';
  process.env.FIRM_URL = FIRM;
  firmConfig._test({ resetCache: true });
  hostRouteService._reset();

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(pageLanding.pageHostMiddleware({ getDb: () => db }));
  // express.static stand-ins for the allowlisted assets
  app.get('/forms/render.html', (req, res) => res.type('html').send('RENDER'));
  app.get('/forms/hooks/:name', (req, res) => res.type('js').send('//hook'));
  app.get('/theme.css', (req, res) => res.type('css').send(':root{--ui:x}'));
  app.get('/css/yc-forms.css', (req, res) => res.type('css').send('/*css*/'));
  app.get('/js/yc-forms.js', (req, res) => res.type('js').send('//js'));
  // the server.js single-segment /:page static catch-all stand-in
  app.get('/:page', (req, res, next) => {
    if (req.params.page === 'settings') return res.send('SETTINGS_HTML');
    if (req.params.page === 'docReq') return res.send('DOCREQPAGE');
    next();
  });
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/f.js'));
  app.use(pageLanding); // the /p/:slug router half
  app.get('/api/ext/forms/:key', (req, res) => res.json({ probe: 'EXTGET' }));
  app.post('/api/ext/forms/:key/submit', (req, res) => res.json({ probe: 'EXTPOST' }));
  app.get('/r/:slug', (req, res) => res.redirect(302, 'https://target.example/x'));
  // routes/booking.js + routes/manage.js stand-ins. Shapes copied from the
  // real routers (booking.js: '/book/:slug' + the '/b/:slug' alias added
  // 2026-08-16; manage.js: '/m/:token' and the tokenless '/m'). The real
  // handlers pull DB rows and luxon; the host router never reaches them, so
  // probes are enough — what is under test is WHICH host lets them answer.
  app.get(['/book/:slug', '/b/:slug'], (req, res) => res.json({ probe: 'BOOKSHELL', slug: req.params.slug }));
  app.get('/api/book/:slug/config',  (req, res) => res.json({ probe: 'BOOKCONFIG' }));
  app.get('/api/book/:slug/contact', (req, res) => res.json({ probe: 'BOOKCONTACT' }));
  app.get('/api/book/:slug/slots',   (req, res) => res.json({ probe: 'BOOKSLOTS' }));
  app.post('/api/book/:slug',        (req, res) => res.json({ probe: 'BOOKPOST' }));
  app.post('/api/book/:slug/visit',  (req, res) => res.json({ probe: 'BOOKVISIT' }));
  app.get('/api/book/:slug/visit',   (req, res) => res.json({ probe: 'BOOKVISITGET' }));
  app.post('/api/book/:slug/:other', (req, res) => res.json({ probe: 'BOOKOTHERPOST' }));
  app.post('/api/contacts/:id/booking-link', (req, res) => res.json({ probe: 'BOOKINGLINK' }));
  app.get(['/m', '/m/:token'],       (req, res) => res.json({ probe: 'MANAGESHELL' }));
  app.get('/api/manage-config',      (req, res) => res.json({ probe: 'MANAGECONFIG' }));
  app.get('/api/m/:token',           (req, res) => res.json({ probe: 'MGET' }));
  // the document-request page and its four routes (routes/api.checklists.js)
  app.get('/api/public/docs/:caseId',        (req, res) => res.json({ probe: 'DOCSGET' }));
  app.post('/api/public/get-upload-link',    (req, res) => res.json({ probe: 'DOCSLINK' }));
  app.post('/api/public/upload-landed',      (req, res) => res.json({ probe: 'DOCSLANDED' }));
  app.post('/api/public/upload-complete',    (req, res) => res.json({ probe: 'DOCSDONE' }));
  app.all(['/api/public/:other', '/api/public/docs/:a/:b', '/docReq/:x', '/docReq.html'], (req, res) => res.json({ probe: 'LEAK' }));
  app.get('/api/m/:token/slots',     (req, res) => res.json({ probe: 'MSLOTS' }));
  app.post('/api/m/:token/cancel',       (req, res) => res.json({ probe: 'MCANCEL' }));
  app.post('/api/m/:token/reschedule',   (req, res) => res.json({ probe: 'MRESCHED' }));
  // routes/videoLanding.js + routes/api.videos.js stand-ins (2026-08-17
  // slice). Same convention as the booking/manage probes above: the host
  // router is what's under test, not the handlers.
  app.get('/v/:slug',                   (req, res) => res.type('html').send('VIDEOSHELL'));
  app.post('/api/v/:slug/track',        (req, res) => res.json({ probe: 'VTRACK' }));
  app.post('/api/v/:slug/cta-click',    (req, res) => res.json({ probe: 'VCTA' }));
  app.get('/api/videos',                (req, res) => res.json({ probe: 'VIDEOSAPI' }));
  // routes/taskActions.js + routes/decisionActions.js stand-ins (2026-08-17).
  app.get('/t/:token',                  (req, res) => res.type('html').send('TASKPAGE'));
  app.post('/t/:token/complete',        (req, res) => res.json({ probe: 'TCOMPLETE' }));
  app.post('/t/:token/cancel',          (req, res) => res.json({ probe: 'TCANCEL' }));
  app.get('/t/:token/status.svg',       (req, res) => res.type('image/svg+xml').send('<svg/>'));
  app.get('/d/:token',                  (req, res) => res.type('html').send('DECISIONPAGE'));
  app.get('/d/:token/:value',           (req, res) => res.type('html').send('DECISIONCONFIRM'));
  app.post('/d/:token/respond',         (req, res) => res.json({ probe: 'DRESPOND' }));
  // routes/ctaActions.js + routes/api.cta.js stand-ins (2026-10-07, CTA S2).
  app.get('/c/:token',                  (req, res) => res.type('html').send('CTAPAGE'));
  app.get('/c/:token/:value',           (req, res) => res.type('html').send('CTACONFIRM'));
  app.post('/c/:token/respond',         (req, res) => res.json({ probe: 'CRESPOND' }));
  // routes/unsubActions.js stand-ins (2026-10-30, YisraMail P3). The one-click
  // stand-in answers like the real route: 200, empty, no Location.
  app.get('/u/:token',                  (req, res) => res.type('html').send('UNSUBPAGE'));
  app.post('/u/:token',                 (req, res) => res.status(200).end());
  app.post('/u/:token/prefs',           (req, res) => res.type('html').send('UNSUBPREFS'));
  app.get('/api/cta',                   (req, res) => res.json({ probe: 'CTALIST' }));
  app.post('/api/cta',                  (req, res) => res.json({ probe: 'CTAMINT' }));
  app.post('/api/videos/upload-asset',  (req, res) => res.json({ probe: 'VIDEOUPLOAD' }));
  app.get('/login', (req, res) => res.send('LOGIN'));
  app.get('/api/firm-data', (req, res) => res.json({ probe: 'FIRMDATA' }));
  app.get('/api/form-templates', (req, res) => res.json({ probe: 'TEMPLATES' }));
  app.get('/', (req, res) => res.send('SHELL'));

  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  resetPublicHosts();
  delete process.env.LANDING_REDIRECT;
  firmConfig._test({ resetCache: true });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});

const onHost = (host, p, opts = {}) =>
  fetch(base + p, {
    redirect: 'manual',
    ...opts,
    headers: { 'x-original-host': host, ...(opts.headers || {}) },
  });
const landing = (p, opts) => onHost('4lsg.com', p, opts);
const appHost = (p, opts) => onHost('app.4lsg.com', p, opts);

// ── landing host: the allowlist ────────────────────────────────────────────
describe('landing host — allowlist serves', () => {
  test('GET /p/:slug serves the live page', async () => {
    const res = await landing('/p/mypage');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('MYPAGE');
  });

  test('root-slug page serves — 4lsg.com/mypage', async () => {
    const res = await landing('/mypage');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('MYPAGE');
  });

  test('LOCK: authored <script> serves VERBATIM (pages stay ungated)', async () => {
    const res = await landing('/mypage');
    expect(await res.text()).toContain('<script>window.__x=1');
  });

  test('POST to a root-slug page follows the submit contract (always 303)', async () => {
    const res = await landing('/mypage', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=x',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/mypage?submitted=1');
  });

  test('draft page does NOT serve at root or /p — dead-page redirect', async () => {
    for (const p of ['/draftpage', '/p/draftpage']) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
  });

  test('GET /f/:key redirects to the renderer, noindex header set', async () => {
    const res = await landing('/f/intake?case_id=AB12CD34');
    expect(res.status).toBe(302);
    expect(res.headers.get('location'))
      .toBe('/forms/render.html?form_key=intake&ext=1&case_id=AB12CD34');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('renderer + hooks + assets serve; renderer carries noindex, css does not', async () => {
    const r = await landing('/forms/render.html?form_key=x&ext=1');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('RENDER');
    expect(r.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    expect((await landing('/forms/hooks/_yc_hook_util.js')).status).toBe(200);
    const css = await landing('/css/yc-forms.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('x-robots-tag')).toBeNull();
    expect((await landing('/js/yc-forms.js')).status).toBe(200);

    // theme.css is a HARD dependency of the tokenised yc-forms.css — without
    // it the external form renders completely unstyled. Locked because the
    // failure is silent (a 302 to the firm site, not an error) and only
    // visible by eye. Regression: 2026-09-04.
    const theme = await landing('/theme.css');
    expect(theme.status).toBe(200);
    expect(theme.headers.get('content-type')).toMatch(/text\/css/);
    expect(theme.headers.get('x-robots-tag')).toBeNull();
  });

  test('/api/ext GET + submit work, noindex set', async () => {
    const g = await landing('/api/ext/forms/intake?case_id=x');
    expect(g.status).toBe(200);
    expect((await g.json()).probe).toBe('EXTGET');
    expect(g.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const p = await landing('/api/ext/forms/intake/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: {} }),
    });
    expect(p.status).toBe(200);
    expect((await p.json()).probe).toBe('EXTPOST');
  });

  test('/r/:slug short-links serve on the landing host', async () => {
    const res = await landing('/r/promo');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://target.example/x');
  });

  test('pages do NOT carry the noindex header (marketing stays indexable)', async () => {
    const res = await landing('/p/mypage');
    expect(res.headers.get('x-robots-tag')).toBeNull();
  });
});

describe('landing host — everything else is dead', () => {
  test('/login, APIs, and the shell root never answer', async () => {
    for (const p of ['/login', '/api/firm-data', '/api/form-templates']) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
      // and specifically: not the app's payloads
      expect(await res.text()).not.toContain('LOGIN');
    }
    const root = await landing('/');
    expect(root.status).toBe(302);
    expect(root.headers.get('location')).toBe(FIRM);
  });

  test('static shell pages are unreachable — /:page catch-all never fires', async () => {
    const res = await landing('/settings');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(FIRM);
  });

  test('POST to a dead path → 303 firm site; odd method → 405', async () => {
    const p = await landing('/login', { method: 'POST' });
    expect(p.status).toBe(303);
    expect(p.headers.get('location')).toBe(FIRM);
    const d = await landing('/anything', { method: 'DELETE' });
    expect(d.status).toBe(405);
  });
});

// Whether a path is dead depends on the host, and a cache in front that keys
// on the origin's URL (a Cloudflare Worker's fetch) would hand one host's
// answer to another: every such answer says no-store.
describe('landing host — the answers the host router itself generates are never cacheable', () => {
  const noStore = (res) => expect(res.headers.get('cache-control')).toBe('no-store');

  test('a dead path with a cacheable extension: 302 (GET, HEAD) and 303 (POST), no-store', async () => {
    for (const p of ['/scripts.js', '/style.css', '/login', '/']) {
      const g = await landing(p);
      expect([p, g.status, g.headers.get('location')]).toEqual([p, 302, FIRM]);
      noStore(g);
      const h = await landing(p, { method: 'HEAD' });
      expect(h.status).toBe(302);
      noStore(h);
      const post = await landing(p, { method: 'POST' });
      expect(post.status).toBe(303);
      noStore(post);
    }
  });

  test('with no firm site to send to: the 404 is no-store too', async () => {
    process.env.FIRM_URL = '';
    firmConfig._test({ resetCache: true });
    try {
      const res = await landing('/scripts.js');
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('Not found');
      noStore(res);
    } finally {
      process.env.FIRM_URL = FIRM;
      firmConfig._test({ resetCache: true });
    }
  });

  test('/p with no live page: the dead answer of the /p router itself is no-store, on either host', async () => {
    const g = await landing('/p/draftpage');
    expect([g.status, g.headers.get('location')]).toEqual([302, FIRM]);
    noStore(g);
    const post = await appHost('/p/draftpage', { method: 'POST' });   // a POST is never moved to the landing host
    expect([post.status, post.headers.get('location')]).toEqual([303, FIRM]);
    noStore(post);
  });

  test('the 405s are no-store: a dead path and an address', async () => {
    const dead = await landing('/scripts.js', { method: 'DELETE' });
    expect(dead.status).toBe(405);
    noStore(dead);
    const addr = await landing('/booknow', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
    expect(addr.status).toBe(405);
    noStore(addr);
  });

  test('a page submit\'s 303 is no-store', async () => {
    const res = await landing('/mypage', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=a' });
    expect(res.status).toBe(303);
    noStore(res);
  });

  test('the redirects to another host are no-store: canonical address, migrated path', async () => {
    const pin = await landing('/go/offer');
    expect(pin.status).toBe(302);
    noStore(pin);
    const migrated = await appHost('/p/mypage?x=1');
    expect(migrated.status).toBe(302);
    expect(migrated.headers.get('location')).toBe('https://4lsg.com/p/mypage?x=1');
    noStore(migrated);
  });
});

// ── app host: redirects ────────────────────────────────────────────────────
describe('app host — migrated GET surface redirects, query intact', () => {
  test('/p/* and /f/* 302 to the landing host with the full query string', async () => {
    const p = await appHost('/p/mypage?a=1&b=two%20words');
    expect(p.status).toBe(302);
    expect(p.headers.get('location')).toBe('https://4lsg.com/p/mypage?a=1&b=two%20words');

    const f = await appHost('/f/intake?case_id=AB12CD34&src=fb');
    expect(f.status).toBe(302);
    expect(f.headers.get('location')).toBe('https://4lsg.com/f/intake?case_id=AB12CD34&src=fb');
  });

  test('ext-mode render redirects; INTERNAL render stays on the app host', async () => {
    const ext = await appHost('/forms/render.html?form_key=x&ext=1');
    expect(ext.status).toBe(302);
    expect(ext.headers.get('location')).toBe('https://4lsg.com/forms/render.html?form_key=x&ext=1');

    const internal = await appHost('/forms/render.html?form_key=x&preview=1');
    expect(internal.status).toBe(200);
    expect(await internal.text()).toBe('RENDER');
  });

  test('POST /p/:slug does NOT redirect — in-flight submits finish where they started', async () => {
    const res = await appHost('/p/mypage', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=x',
    });
    expect(res.status).toBe(303); // handled locally by the /p router
    expect(res.headers.get('location')).toBe('/p/mypage?submitted=1');
  });

  test('/book/*, /b/* and /m* 302 to the landing host, query intact', async () => {
    const tok = 'e'.repeat(32);
    const cases = [
      ['/book/consult?c=' + tok, 'https://4lsg.com/book/consult?c=' + tok],
      ['/b/consult',             'https://4lsg.com/b/consult'],
      ['/m/' + tok,              'https://4lsg.com/m/' + tok],
      ['/m',                     'https://4lsg.com/m'],
    ];
    for (const [from, to] of cases) {
      const res = await appHost(from);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(to);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  test('the XHR endpoints do NOT move — they stay on whichever host served the shell', async () => {
    const tok = 'e'.repeat(32);
    for (const [p, probe] of [
      ['/api/book/consult/config', 'BOOKCONFIG'],
      ['/api/book/consult/slots?date=2026-09-01', 'BOOKSLOTS'],
      ['/api/manage-config', 'MANAGECONFIG'],
      ['/api/m/' + tok, 'MGET'],
    ]) {
      const res = await appHost(p);
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('LOCK: POSTs to the booking/manage paths never redirect (302 drops the body)', async () => {
    const tok = 'e'.repeat(32);
    for (const [p, probe] of [
      ['/api/book/consult', 'BOOKPOST'],
      ['/api/m/' + tok + '/cancel', 'MCANCEL'],
      ['/api/m/' + tok + '/reschedule', 'MRESCHED'],
    ]) {
      const res = await appHost(p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('app host is otherwise untouched — shell, login, root-slug NOT hijacked', async () => {
    expect(await (await appHost('/')).text()).toBe('SHELL');
    expect(await (await appHost('/login')).text()).toBe('LOGIN');
    // root slugs are a LANDING-host feature only
    expect(await (await appHost('/settings')).text()).toBe('SETTINGS_HTML');
  });
});

// ── booking + manage on the landing host (2026-08-16 follow-up slice) ──────
describe('landing host — booking surface', () => {
  test('GET /book/:slug and the /b alias both serve the widget shell', async () => {
    for (const p of ['/book/consult', '/b/consult']) {
      const res = await landing(p);
      expect(res.status).toBe(200);
      const j = await res.json();
      expect(j.probe).toBe('BOOKSHELL');
      expect(j.slug).toBe('consult');
    }
  });

  test('the three GET /api/book/* endpoints serve', async () => {
    const tok = 'a'.repeat(32);
    const probes = [
      ['/api/book/consult/config', 'BOOKCONFIG'],
      ['/api/book/consult/contact?c=' + tok, 'BOOKCONTACT'],
      ['/api/book/consult/slots?date=2026-09-01', 'BOOKSLOTS'],
    ];
    for (const [p, probe] of probes) {
      const res = await landing(p);
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('POST /api/book/:slug books — the one POST the booking set allows', async () => {
    const res = await landing('/api/book/consult', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ first: 'A' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).probe).toBe('BOOKPOST');
  });

  test('GET on the booking POST path is NOT allowlisted (method-aware)', async () => {
    const res = await landing('/api/book/consult');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(FIRM);
  });

  // Leads L3a — the page's visit report.
  test('POST /api/book/:slug/visit serves, and carries noindex like the rest of the set', async () => {
    const res = await landing('/api/book/consult/visit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: 'site-a' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).probe).toBe('BOOKVISIT');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('the visit path is POST only, and exactly that path: a GET of it and a POST one segment off are dead ends', async () => {
    const get = await landing('/api/book/consult/visit');
    expect(get.status).toBe(302);
    expect(get.headers.get('location')).toBe(FIRM);
    for (const p of ['/api/book/consult/visits', '/api/book/consult/visit/x', '/api/book/consult/other', '/api/book/a/b/visit']) {
      const res = await landing(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect([p, res.status, res.headers.get('location')]).toEqual([p, 303, FIRM]);
      expect(await res.text()).not.toMatch(/BOOKVISIT|BOOKOTHERPOST/);
    }
  });
});

describe('landing host — manage surface', () => {
  const tok = 'b'.repeat(32);

  test('/m/:token, bare /m, /api/manage-config and the /api/m/* GETs serve', async () => {
    const cases = [
      ['/m/' + tok, 'MANAGESHELL'],
      ['/m', 'MANAGESHELL'],
      ['/api/manage-config', 'MANAGECONFIG'],
      ['/api/m/' + tok, 'MGET'],
      ['/api/m/' + tok + '/slots?date=2026-09-01', 'MSLOTS'],
    ];
    for (const [p, probe] of cases) {
      const res = await landing(p);
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('cancel + reschedule POSTs serve', async () => {
    for (const [action, probe] of [['cancel', 'MCANCEL'], ['reschedule', 'MRESCHED']]) {
      const res = await landing('/api/m/' + tok + '/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });
});

describe('landing host — the internal booking route stays out', () => {
  test('LOCK: POST /api/contacts/:id/booking-link (jwtOrApiKey) is NOT allowlisted', async () => {
    // Lives in routes/booking.js next to the public set but on a different
    // path prefix. A startsWith('/api/book/') allowlist would also exclude it
    // — this test exists so a future "simplify to a prefix" refactor that
    // reaches for '/api/' or '/api/contacts' can't quietly widen the boundary.
    const res = await landing('/api/contacts/42/booking-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(303);            // POST dead-page → firm site
    expect(res.headers.get('location')).toBe(FIRM);
    expect(await res.text()).not.toContain('BOOKINGLINK');
  });

  test('the shells are not reachable by their raw static filenames', async () => {
    // public/book.html and public/manage.html exist; neither is allowlisted,
    // so express.static can never hand them out on the landing host.
    for (const p of ['/book.html', '/manage.html']) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
  });
});

// ── the precedence lock ────────────────────────────────────────────────────
describe('allowlist beats root-slug pages (staff pages cannot shadow repo routes)', () => {
  test('a LIVE page slugged "m" does NOT shadow bare /m or /m/:token', async () => {
    const bare = await landing('/m');
    expect(bare.status).toBe(200);
    expect((await bare.json()).probe).toBe('MANAGESHELL');

    const tokened = await landing('/m/' + 'c'.repeat(32));
    expect((await tokened.json()).probe).toBe('MANAGESHELL');
  });

  test('…and that page is still reachable at its prefix form /p/m', async () => {
    const res = await landing('/p/m');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('PAGE_SLUG_M');
  });

  test('a LIVE page slugged "book" DOES serve at bare /book (not over-allowlisted)', async () => {
    // Only the two-segment /book/:slug is allowlisted, so a marketing page
    // named "book" keeps the pretty root URL and collides with nothing.
    const res = await landing('/book');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('PAGE_SLUG_BOOK');
  });

  test('…while /book/:slug underneath it still reaches the booking router', async () => {
    const res = await landing('/book/consult');
    expect((await res.json()).probe).toBe('BOOKSHELL');
  });
});

// ── robots ─────────────────────────────────────────────────────────────────
describe('noindex covers the whole booking/manage set', () => {
  test('shells and APIs carry X-Robots-Tag', async () => {
    const tok = 'd'.repeat(32);
    const paths = [
      '/book/consult', '/b/consult',
      '/api/book/consult/config', '/api/book/consult/contact?c=' + tok,
      '/api/book/consult/slots?date=2026-09-01',
      '/m', '/m/' + tok, '/api/m/' + tok, '/api/m/' + tok + '/slots',
    ];
    for (const p of paths) {
      const res = await landing(p);
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }
  });

  test('/api/manage-config deliberately does NOT (firm-public, no token)', async () => {
    const res = await landing('/api/manage-config');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBeNull();
  });
});

// ── video landing surface (2026-08-17 slice) ───────────────────────────────
describe('video landing on the landing host', () => {
  test('GET /v/:slug serves the video page', async () => {
    const res = await landing('/v/welcome?c=42');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('VIDEOSHELL');
  });

  test('the two beacon POSTs serve on the landing host', async () => {
    for (const [p, probe] of [
      ['/api/v/welcome/track', 'VTRACK'],
      ['/api/v/welcome/cta-click', 'VCTA'],
    ]) {
      const res = await landing(p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('LOCK: pageLanding adds no path-level noindex for /v/ — the bare page must stay indexable', async () => {
    // SCOPE, because the previous version of this test was misleading: this
    // suite mounts a STUB /v/:slug, so it can only prove the PATH-level
    // decision — that /v/ is absent from isCredentialedPath, which is
    // path-only by design. Putting /v/ there would noindex the bare marketing
    // URL, which is exactly what we do not want.
    //
    // The QUERY-level decision (?ct= and ?c= are both noindex) is made by the
    // real handler in routes/videoLanding.js and is locked in
    // tests/videoLanding.actionUrl.test.js → 'X-Robots-Tag on /v/:slug'.
    // Asserting it here against a stub would only prove the stub sets no
    // headers — which is how a ?ct= bearer went uncovered in the first place.
    const res = await landing('/v/welcome');
    expect(res.headers.get('x-robots-tag')).toBeNull();
  });

  test('LOCK: the authoring API stays dead on the landing host', async () => {
    const g = await landing('/api/videos');
    expect(g.status).toBe(302);
    expect(g.headers.get('location')).toBe(FIRM);
    const u = await landing('/api/videos/upload-asset', { method: 'POST' });
    expect(u.status).toBe(303);
    expect(u.headers.get('location')).toBe(FIRM);
  });

  test('app host 302s GET /v/* to the landing host, query intact', async () => {
    const res = await appHost('/v/welcome?c=42');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://4lsg.com/v/welcome?c=42');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('LOCK: the beacon POSTs never meet a 302 — served in place on the app host', async () => {
    const res = await appHost('/api/v/welcome/track', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect((await res.json()).probe).toBe('VTRACK');
  });

  test('LOCK: bare /v is NOT allowlisted, and reserved — a page slugged "v" never serves there', async () => {
    // One-character first segments belong to the platform (hosts-routes S1).
    // The row is a fixture that reached the table past the write check.
    for (const method of ['GET', 'POST']) {
      const res = await landing('/v', { method });
      expect(res.status).toBe(method === 'POST' ? 303 : 302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
    expect(await (await landing('/p/v')).text()).toContain('PAGE_SLUG_V');
    // every spelling of the one-character address, and HEAD
    for (const p of ['/V', '//v', '/v/', '/v//']) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
    expect((await landing('/v', { method: 'HEAD' })).status).toBe(302);
    // the same spellings of a two-character slug still serve
    for (const p of ['/BOOK', '//book', '/book/']) {
      expect(await (await landing(p)).text()).toContain('PAGE_SLUG_BOOK');
    }
  });

  test('secondary landing host canonicalizes GET /v/* to the apex before serving', async () => {
    const res = await onHost('www.4lsg.com', '/v/welcome?c=42');
    // With www a public host this would 302 to the apex; with the test's
    // single-host config www is NOT a landing host, so the app-host redirect
    // branch answers — either way the browser lands on 4lsg.com with the
    // query intact, which is the invariant that matters.
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://4lsg.com/v/welcome?c=42');
  });
});

// ── header spoofing cannot widen access ────────────────────────────────────
describe('landing membership is spoof-proof (union rule)', () => {
  test('claiming app.4lsg.com via headers while another candidate names the landing host still gates', async () => {
    // Page JS on the landing origin trying to un-gate itself with a
    // same-origin fetch: x-original-host says app, but x-forwarded-host (or
    // in production the raw Host of the landing mapping) says 4lsg.com.
    const res = await fetch(base + '/login', {
      redirect: 'manual',
      headers: {
        'x-original-host': 'app.4lsg.com',
        'x-forwarded-host': '4lsg.com',
      },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(FIRM); // gated, not LOGIN
  });

  test('an x-original-host that reads as no host at all does not un-gate a landing host', async () => {
    // mode off: the effective host is '' — the other candidate still names the landing host
    for (const xoh of [':80', ':', ' ']) {
      const res = await fetch(base + '/login', { redirect: 'manual', headers: { 'x-original-host': xoh, 'x-forwarded-host': '4lsg.com' } });
      expect([xoh, res.status, res.headers.get('location')]).toEqual([xoh, 302, FIRM]);
    }
  });

  test('spoofing the landing host FROM the app host only restricts (harmless direction)', async () => {
    const res = await onHost('4lsg.com', '/login'); // x-original-host: 4lsg.com, raw Host 127.0.0.1
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(FIRM);
  });
});

// ── canonical landing host ─────────────────────────────────────────────────
describe('secondary landing hosts canonicalize to the primary public host', () => {
  const withWww = async (fn) => {
    seedPublicHosts('4lsg.com,www.4lsg.com');
    try { await fn(); } finally { seedPublicHosts('4lsg.com'); }
  };

  test('GET on www 302s to the canonical host, path + query intact', async () => {
    await withWww(async () => {
      const root = await onHost('www.4lsg.com', '/');
      expect(root.status).toBe(302);
      expect(root.headers.get('location')).toBe('https://4lsg.com/');

      const f = await onHost('www.4lsg.com', '/f/intake?case_id=AB12CD34&src=fb');
      expect(f.status).toBe(302);
      expect(f.headers.get('location'))
        .toBe('https://4lsg.com/f/intake?case_id=AB12CD34&src=fb');

      const p = await onHost('www.4lsg.com', '/p/mypage?x=1');
      expect(p.status).toBe(302);
      expect(p.headers.get('location')).toBe('https://4lsg.com/p/mypage?x=1');
    });
  });

  test('the canonical host itself never self-redirects', async () => {
    await withWww(async () => {
      const res = await landing('/p/mypage');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('MYPAGE');
    });
  });

  test('www is still GATED — canonicalization is not a bypass', async () => {
    await withWww(async () => {
      // /login is not allowlisted; on a secondary landing host a GET is
      // canonicalized (and gated again on arrival), never served.
      const res = await onHost('www.4lsg.com', '/login');
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://4lsg.com/login');
      expect(await res.text()).not.toContain('LOGIN');
      // POST is served in place — and still dead-ended, not passed through.
      const post = await onHost('www.4lsg.com', '/login', { method: 'POST' });
      expect(post.status).toBe(303);
      expect(post.headers.get('location')).toBe(FIRM);
    });
  });

  test('POST to an allowlisted path on www is served in place (body preserved)', async () => {
    await withWww(async () => {
      const res = await onHost('www.4lsg.com', '/p/mypage', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=x',
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('/p/mypage?submitted=1');
    });
  });

  test('a host that is NOT a public host is unaffected by canonicalization', async () => {
    await withWww(async () => {
      expect(await (await appHost('/login')).text()).toBe('LOGIN');
    });
  });

  test('booking/manage GETs on www canonicalize; their POSTs are served in place', async () => {
    // Interaction lock between this and the 2026-08-16 booking/manage slice:
    // canonicalization (step 0) runs BEFORE the allowlist, so a booking link
    // always ends on one origin. POSTs skip step 0 by design and must still
    // be ALLOWED here, not dead-ended — an in-flight booking or cancel from
    // a page loaded on www has to complete.
    await withWww(async () => {
      const tok = 'a'.repeat(32);
      for (const [from, to] of [
        ['/book/consult', 'https://4lsg.com/book/consult'],
        ['/b/consult',    'https://4lsg.com/b/consult'],
        ['/m/' + tok,     'https://4lsg.com/m/' + tok],
      ]) {
        const res = await onHost('www.4lsg.com', from);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe(to);
      }

      for (const [p, probe] of [
        ['/api/book/consult', 'BOOKPOST'],
        ['/api/m/' + tok + '/cancel', 'MCANCEL'],
      ]) {
        const res = await onHost('www.4lsg.com', p, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(res.status).toBe(200);
        expect((await res.json()).probe).toBe(probe);
      }
    });
  });
});

// ── pinned pages serve ONLY on landing hosts (P0 #2, 2026-10-21) ──────────
describe('pinned pages serve ONLY on landing hosts', () => {
  test('LOCK: an app-host pin at "/" never replaces the shell', async () => {
    for (const method of ['GET', 'HEAD']) {
      const res = await appHost('/', { method });
      expect(res.status).toBe(200);
      if (method === 'GET') expect(await res.text()).toBe('SHELL');
    }
  });

  test('LOCK: an app-host pin never shadows an app route, GET or POST', async () => {
    expect(await (await appHost('/login')).text()).toBe('LOGIN');
    const post = await appHost('/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=x',
    });
    expect(post.status).not.toBe(303);
    expect(await post.text()).not.toContain('PIN_APP');
  });

  test('LOCK: a client-claimed host cannot pull a non-landing pin onto the landing origin', async () => {
    // Landing request (x-forwarded-host names 4lsg.com) whose effective
    // host claims app.4lsg.com: the pin lookup must not use the claim.
    for (const p of ['/', '/login']) {
      const res = await fetch(base + p, {
        redirect: 'manual',
        headers: { 'x-original-host': 'app.4lsg.com', 'x-forwarded-host': '4lsg.com' },
      });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
  });

  test('a pin on an unregistered host is inert (falls through, never served)', async () => {
    const res = await onHost('offers.example.com', '/');
    expect(await res.text()).not.toContain('PIN_UNREGISTERED');
  });

  test('a pin on the landing host still serves (GET) and submits (POST)', async () => {
    const res = await landing('/pinned-page');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('PIN_LANDING');
    const post = await landing('/pinned-page', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=x',
    });
    expect(post.status).toBe(303);
    expect(post.headers.get('location')).toBe('/pinned-page?submitted=1');
  });

  test('a pin whose first segment is one character is inert, GET and POST', async () => {
    for (const p of ['/x', '/x/offer']) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
      const post = await landing(p, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=x',
      });
      expect(post.status).toBe(303);
      expect(post.headers.get('location')).toBe(FIRM);
    }
    // only the FIRST segment is judged, and only at one character
    expect(await (await landing('/xy/z')).text()).toContain('PIN_TWO_CHAR');
  });

  test('with no public host, no pin serves anywhere', async () => {
    seedPublicHosts('');
    try {
      expect(await (await landing('/pinned-page')).text()).not.toContain('PIN_LANDING');
      expect(await (await appHost('/')).text()).toBe('SHELL');
    } finally {
      seedPublicHosts('4lsg.com');
    }
  });
});

// ── addresses (host_routes) — hosts-routes S2 ──────────────────────────────
describe('addresses: one of each kind, served at the address', () => {
  test('page: serves, and is indexable on the primary host', async () => {
    const res = await landing('/pinned-page');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('PIN_LANDING');
    expect(res.headers.get('x-robots-tag')).toBeNull();
  });

  test('booking: the widget shell with the view named in it, noindex, never the pathname slug', async () => {
    const res = await landing('/booknow?c=TOKEN');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const html = await res.text();
    expect(html).toContain('<meta name="yc-book-slug" content="bk-consult">');
    expect(html).toContain('<meta name="yc-book-src" content="ads">');
    expect(html).toContain("metaValue('yc-book-slug')");   // the real public/book.html, which reads it
    // no default tag on the row → no src meta
    const plain = await (await landing('/book-plain')).text();
    expect(plain).toContain('<meta name="yc-book-slug" content="bk-consult">');
    expect(plain).not.toContain('<meta name="yc-book-src"');
  });

  test('form: the real /f/:key hand-off, on this host, query forwarded, noindex', async () => {
    const res = await landing('/apply?case_id=AB12CD34&src=fb');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/forms/render.html?form_key=intake_form&ext=1&case_id=AB12CD34&src=fb');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('redirect: the real /r/:slug route answers', async () => {
    const res = await landing('/pay?x=1');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://target.example/x');
  });

  test('HEAD is served like GET; other methods are a 405 naming what is allowed', async () => {
    expect((await landing('/pinned-page', { method: 'HEAD' })).status).toBe(200);
    expect((await landing('/booknow', { method: 'HEAD' })).status).toBe(200);
    for (const [p, allow] of [['/booknow', 'GET, HEAD'], ['/apply', 'GET, HEAD'], ['/pay', 'GET, HEAD'], ['/go/offer', 'GET, HEAD']]) {
      const res = await landing(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
      expect([p, res.status, res.headers.get('allow')]).toEqual([p, 405, allow]);
    }
    const del = await landing('/pinned-page', { method: 'DELETE' });
    expect([del.status, del.headers.get('allow')]).toEqual([405, 'GET, HEAD, POST']);
  });

  test('the address is matched whatever its case or slashes', async () => {
    for (const p of ['/Pinned-Page', '/pinned-page/', '/PINNED-PAGE//']) {
      expect(await (await landing(p)).text()).toContain('PIN_LANDING');
    }
  });

  test('an address beats a root slug of the same name', async () => {
    expect(await (await landing('/shadowed')).text()).toContain('PIN_LANDING');
    expect(await (await landing('/p/shadowed')).text()).toContain('ROOT_SLUG_SHADOWED');
  });

  test('the allowlist beats an address: a row at /b/hijack never serves', async () => {
    const res = await landing('/b/hijack');
    expect((await res.json()).probe).toBe('BOOKSHELL');
  });

  test('HEAD on a form or short-link address reaches the same route as GET', async () => {
    const f = await landing('/apply', { method: 'HEAD' });
    expect([f.status, f.headers.get('location')]).toEqual([302, '/forms/render.html?form_key=intake_form&ext=1']);
    const r = await landing('/pay', { method: 'HEAD' });
    expect([r.status, r.headers.get('location')]).toEqual([302, 'https://target.example/x']);
  });

  test('a malformed row (unknown kind or mode, a target outside its shape) behaves as if absent', async () => {
    for (const p of ['/bad-kind', '/bad-form', '/bad-link', '/bad-mode', '/bad-book']) {
      const res = await landing(p);
      expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, FIRM]);
    }
  });

  test('a page address whose page is a draft or gone behaves as if the row were absent', async () => {
    for (const p of ['/draft-addr', '/gone-addr']) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
  });
});

describe('addresses: mode redirect sends to the canonical path on the primary host', () => {
  test('page, booking (default src added), form — query intact, never cached', async () => {
    const cases = [
      ['/go/offer?utm=1', 'https://4lsg.com/p/pin-landing?utm=1'],
      ['/go/offer', 'https://4lsg.com/p/pin-landing'],
      ['/go/book', 'https://4lsg.com/b/bk-consult?src=ads'],
      ['/go/book?c=TOKEN', 'https://4lsg.com/b/bk-consult?c=TOKEN&src=ads'],
      ['/go/book?src=mailer', 'https://4lsg.com/b/bk-consult?src=mailer'],     // the visitor's own tag wins
      ['/go/book?src=', 'https://4lsg.com/b/bk-consult?src='],                // present, even empty: left alone
      ['/go/book?', 'https://4lsg.com/b/bk-consult?src=ads'],                 // a bare "?" is no query
      ['/go/form?case_id=AB', 'https://4lsg.com/f/intake_form?case_id=AB'],
    ];
    for (const [p, loc] of cases) {
      const res = await landing(p);
      expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, loc]);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });
});

// hosts-routes S3c: a host that carries a brand (hosts.brand_id) belongs to
// that brand's group. "The primary" is then its own group's: where a flagged
// sibling sends GET / HEAD, where a redirect-mode address goes, and the host
// whose pages are indexable.
describe('a brand\'s hosts are their own group', () => {
  const withBrand = async (fn) => {
    seedPublicHosts([
      { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
      { id: 2, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1, brand_id: null },
      { id: 3, hostname: 'go.4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
      { id: 4, hostname: 'www.go.4lsg.com', is_primary: 0, redirect_to_primary: 1, brand_id: 7 },
    ]);
    try { await fn(); } finally { seedPublicHosts('4lsg.com'); }
  };
  const go = (p, opts) => onHost('go.4lsg.com', p, opts);

  test('a flagged brand host sends GET to ITS brand\'s primary, not the firm\'s; the firm\'s www still goes to the firm\'s', async () => {
    await withBrand(async () => {
      for (const p of ['/', '/b/consult?c=1', '/login']) {
        const res = await onHost('www.go.4lsg.com', p);
        expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, 'https://go.4lsg.com' + p]);
      }
      const www = await onHost('www.4lsg.com', '/p/mypage?x=1');
      expect([www.status, www.headers.get('location')]).toEqual([302, 'https://4lsg.com/p/mypage?x=1']);
    });
  });

  test('the brand\'s primary serves the public surface in place, and is gated like any public host', async () => {
    await withBrand(async () => {
      const page = await go('/p/mypage');
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('MYPAGE');
      const login = await go('/login');
      expect([login.status, login.headers.get('location')]).toEqual([302, FIRM]);
      expect(await login.text()).not.toContain('LOGIN');
    });
  });

  // hosts-routes S4c1: where a branded host's dead ends go
  describe('dead ends on a brand\'s host go to the brand\'s own site', () => {
    const brandService = require('../services/brandService');
    const BRAND_SITE = 'https://brand-site.example/home';
    const withSite = async (row, fn) => {
      BRANDS.rows = row ? { 7: { id: 7, name: 'B', active: 1, ...row } } : {};
      brandService.invalidate();
      try { await withBrand(fn); } finally { BRANDS.rows = {}; BRANDS.fail = false; brandService.invalidate(); }
    };

    test('GET and HEAD 302, POST 303, to the brand\'s site_url with no-store; the firm\'s host still goes to the firm\'s', async () => {
      await withSite({ site_url: BRAND_SITE }, async () => {
        for (const p of ['/login', '/b', '/b/', '/api/firm-data', '/api/readonly/sql', '/nope/deeper']) {
          const res = await go(p);
          expect([p, res.status, res.headers.get('location'), res.headers.get('cache-control')]).toEqual([p, 302, BRAND_SITE, 'no-store']);
        }
        const head = await go('/login', { method: 'HEAD' });
        expect([head.status, head.headers.get('location')]).toEqual([302, BRAND_SITE]);
        const post = await go('/login', { method: 'POST', body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        expect([post.status, post.headers.get('location')]).toEqual([303, BRAND_SITE]);
        const firm = await landing('/login');
        expect([firm.status, firm.headers.get('location')]).toEqual([302, FIRM]);
      });
    });

    // page-brand slice (2026-12-21): the /p routes' OWN dead ends (a missing or unpublished page, a bad slug, bare
    // /p) pass the middleware as allowed paths and used to answer deadPage(res) with no brand: the firm's site.
    test('a missing page under /p on a brand\'s host: the brand\'s site too (GET, HEAD 302; POST 303) — and the firm\'s on the firm\'s host', async () => {
      await withSite({ site_url: BRAND_SITE }, async () => {
        for (const p of ['/p', '/p/', '/p/no-such-page', '/p/Bad_Slug!', '/p/no-such-page?x=1']) {
          const res = await go(p);
          expect([p, res.status, res.headers.get('location'), res.headers.get('cache-control')]).toEqual([p, 302, BRAND_SITE, 'no-store']);
          const head = await go(p, { method: 'HEAD' });
          expect([p, head.status, head.headers.get('location')]).toEqual([p, 302, BRAND_SITE]);
          const firm = await landing(p);
          expect([p, firm.status, firm.headers.get('location')]).toEqual([p, 302, FIRM]);
        }
        for (const p of ['/p', '/p/', '/p/no-such-page']) {
          const post = await go(p, { method: 'POST', body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
          expect([p, post.status, post.headers.get('location')]).toEqual([p, 303, BRAND_SITE]);
          const firm = await landing(p, { method: 'POST', body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
          expect([p, firm.status, firm.headers.get('location')]).toEqual([p, 303, FIRM]);
        }
        const live = await go('/p/mypage');                      // a live page is still served in place
        expect(live.status).toBe(200);
      });
    });

    test('a missing page under /p, the brand without a usable site or unreadable: the firm\'s site, never an error', async () => {
      await withSite({ site_url: 'javascript:alert(1)' }, async () => {
        const res = await go('/p/no-such-page');
        expect([res.status, res.headers.get('location')]).toEqual([302, FIRM]);
      });
      await withSite({ site_url: BRAND_SITE }, async () => {
        BRANDS.fail = true;
        const res = await go('/p/no-such-page');
        expect([res.status, res.headers.get('location')]).toEqual([302, FIRM]);
      });
    });

    test('a RETIRED brand\'s host still goes to that brand\'s site', async () => {
      await withSite({ site_url: BRAND_SITE, active: 0 }, async () => {
        expect((await go('/login')).headers.get('location')).toBe(BRAND_SITE);
      });
    });

    test.each([
      ['no site_url', { site_url: null }],
      ['an empty site_url', { site_url: '  ' }],
      ['a site_url that is not http(s)', { site_url: 'javascript:alert(1)' }],
      ['a scheme-relative site_url', { site_url: '//evil.example' }],
      ['a site_url that does not parse', { site_url: 'https://' }],
      ['no brands row at all', null],
    ])('%s: the firm\'s site', async (_n, row) => {
      await withSite(row, async () => {
        const res = await go('/login');
        expect([res.status, res.headers.get('location')]).toEqual([302, FIRM]);
      });
    });

    test('a site on this very host (the brand\'s own site, only some paths routed here) is where dead ends go — except from that address itself, which would loop', async () => {
      await withSite({ site_url: 'https://GO.4lsg.com/home/' }, async () => {
        const res = await go('/login');
        expect([res.status, res.headers.get('location')]).toEqual([302, 'https://GO.4lsg.com/home/']);
        for (const p of ['/home', '/home/', '/home?x=1']) {            // already there, and dead here: the firm's site
          const at = await go(p);
          expect([p, at.status, at.headers.get('location')]).toEqual([p, 302, FIRM]);
        }
        expect((await go('/home/deeper')).headers.get('location')).toBe('https://GO.4lsg.com/home/');
      });
      await withSite({ site_url: 'https://brand-site.example/login' }, async () => {   // the same path on ANOTHER host is no loop
        expect((await go('/login')).headers.get('location')).toBe('https://brand-site.example/login');
      });
      await withSite({ site_url: 'https://go.4lsg.com/' }, async () => {
        expect((await go('/login')).headers.get('location')).toBe('https://go.4lsg.com/');
        expect((await go('/x')).headers.get('location')).toBe('https://go.4lsg.com/');
      });
    });

    test('the brands read failing: the firm\'s site, never an error or the app', async () => {
      await withSite({ site_url: BRAND_SITE }, async () => {
        BRANDS.fail = true;
        const res = await go('/login');
        expect([res.status, res.headers.get('location')]).toEqual([302, FIRM]);
        expect(await res.text()).not.toContain('LOGIN');
      });
    });

    test('another method on a dead path is still the 405, and reads no brand', async () => {
      await withSite({ site_url: BRAND_SITE }, async () => {
        db.query.mockClear();
        const res = await go('/login', { method: 'DELETE' });
        expect(res.status).toBe(405);
        expect(db.query.mock.calls.some(([sql]) => /FROM brands/i.test(sql))).toBe(false);
      });
    });
  });

  test('a redirect-mode address on a brand host goes to that brand\'s primary', async () => {
    await withBrand(async () => {
      const res = await go('/go?x=1');
      expect([res.status, res.headers.get('location')]).toEqual([302, 'https://go.4lsg.com/p/pin-landing?x=1']);
    });
  });

  test('robots: a page at an address on the brand\'s primary is indexable, like one on the firm\'s primary', async () => {
    await withBrand(async () => {
      expect((await go('/offer')).headers.get('x-robots-tag')).toBeNull();
      expect((await landing('/pinned-page')).headers.get('x-robots-tag')).toBeNull();
    });
  });

  test('a brand\'s secondary host that serves in place (flag off): its addresses serve, and a page there is noindex', async () => {
    seedPublicHosts([
      { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
      { id: 3, hostname: 'vmc.example', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
      { id: 4, hostname: 'go.4lsg.com', is_primary: 0, redirect_to_primary: 0, brand_id: 7 },
    ]);
    try {
      const page = await go('/offer');
      expect(page.status).toBe(200);
      expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow');     // not its group's primary
      const red = await go('/go?x=1');                                        // redirect mode → the brand's primary
      expect([red.status, red.headers.get('location')]).toEqual([302, 'https://vmc.example/p/pin-landing?x=1']);
      const plain = await go('/p/mypage');                                    // no canonicalize: served here
      expect(plain.status).toBe(200);
    } finally { seedPublicHosts('4lsg.com'); }
  });

  test('only brand hosts, no firm host: the app host still sends the migrated paths off the app origin — to the first public host', async () => {
    seedPublicHosts([{ id: 3, hostname: 'go.4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: 7 }]);
    try {
      const res = await appHost('/p/mypage?x=1');
      expect([res.status, res.headers.get('location')]).toEqual([302, 'https://go.4lsg.com/p/mypage?x=1']);
    } finally { seedPublicHosts('4lsg.com'); }
  });

  test('the app host still sends the migrated paths to the FIRM\'s primary', async () => {
    await withBrand(async () => {
      const res = await appHost('/p/mypage?x=1');
      expect([res.status, res.headers.get('location')]).toEqual([302, 'https://4lsg.com/p/mypage?x=1']);
    });
  });
});

describe('addresses on a secondary landing host are served BEFORE the canonical redirect', () => {
  const withGo = async (fn) => {
    seedPublicHosts('4lsg.com,go.4lsg.com');
    try { await fn(); } finally { seedPublicHosts('4lsg.com'); }
  };
  const go = (p, opts) => onHost('go.4lsg.com', p, opts);

  test('its root and its paths serve in place; POST submits in place', async () => {
    await withGo(async () => {
      const root = await go('/');
      expect(root.status).toBe(200);
      expect(await root.text()).toContain('PIN_GO_SITE');
      expect(await (await go('/offer')).text()).toContain('PIN_LANDING');
      const post = await go('/offer', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
      expect([post.status, post.headers.get('location')]).toEqual([303, '/offer?submitted=1']);
      expect(await (await go('/booknow')).text()).toContain('<meta name="yc-book-slug" content="bk-consult">');
      const form = await go('/apply');
      expect([form.status, form.headers.get('location')]).toEqual([302, '/forms/render.html?form_key=intake_form&ext=1']);
    });
  });

  test('robots: a page there is noindex unless the row is marked as the host\'s own site', async () => {
    await withGo(async () => {
      expect((await go('/')).headers.get('x-robots-tag')).toBeNull();                       // is_site
      expect((await go('/offer')).headers.get('x-robots-tag')).toBe('noindex, nofollow');   // a look-alike
      expect((await landing('/pinned-page')).headers.get('x-robots-tag')).toBeNull();       // the primary host
    });
  });

  test('mode redirect there goes to the PRIMARY host', async () => {
    await withGo(async () => {
      const res = await go('/go?x=1');
      expect([res.status, res.headers.get('location')]).toEqual([302, 'https://4lsg.com/p/pin-landing?x=1']);
    });
  });

  test('everything without an address still canonicalizes; the allowlist is not an address', async () => {
    await withGo(async () => {
      for (const p of ['/nothing-here', '/mypage', '/b/consult?c=1']) {
        const res = await go(p);
        expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, 'https://4lsg.com' + p]);
      }
    });
  });

  test('one host\'s addresses never answer on another host', async () => {
    await withGo(async () => {
      // /offer is go.4lsg.com's; on 4lsg.com it is nothing
      const res = await landing('/offer');
      expect([res.status, res.headers.get('location')]).toEqual([302, FIRM]);
      // /pinned-page is 4lsg.com's; on go it canonicalizes like any unknown path
      const other = await go('/pinned-page');
      expect(other.headers.get('location')).toBe('https://4lsg.com/pinned-page');
    });
  });

  test('once the host is no longer a public host its rows are inert (no serve, no shell replacement)', async () => {
    const res = await go('/');          // the public hosts are back to 4lsg.com only
    expect(await res.text()).toBe('SHELL');
    expect(await (await go('/offer')).text()).not.toContain('PIN_LANDING');
  });
});

describe('addresses: the lookup costs no query while its cache is fresh', () => {
  test('many address and non-address requests → at most one host_routes read', async () => {
    hostRouteService._reset();
    db.query.mockClear();
    for (const p of ['/pinned-page', '/nope', '/booknow', '/also-nope', '/go/offer']) await landing(p);
    const reads = db.query.mock.calls.filter(([sql]) => /FROM host_routes/i.test(sql));
    expect(reads).toHaveLength(1);
  });

  test('an allowlisted or reserved path never consults the table', async () => {
    hostRouteService._reset();
    db.query.mockClear();
    for (const p of ['/b/consult', '/m', '/x', '/x/offer', '/theme.css']) await landing(p);
    expect(db.query.mock.calls.filter(([sql]) => /FROM host_routes/i.test(sql))).toHaveLength(0);
  });

  test('the app host never consults the table', async () => {
    hostRouteService._reset();
    db.query.mockClear();
    await appHost('/'); await appHost('/login'); await appHost('/pinned-page');
    expect(db.query.mock.calls.filter(([sql]) => /FROM host_routes/i.test(sql))).toHaveLength(0);
  });
});

// ── kill switches ──────────────────────────────────────────────────────────
describe('rollout switches restore pre-slice behavior', () => {
  test("landing_redirect='0': app host serves /p and /f locally again", async () => {
    process.env.LANDING_REDIRECT = '0';
    try {
      const p = await appHost('/p/mypage');
      expect(p.status).toBe(200);
      expect(await p.text()).toContain('MYPAGE');
      const f = await appHost('/f/intake?case_id=x');
      expect(f.status).toBe(302);
      expect(f.headers.get('location')).toMatch(/^\/forms\/render\.html\?/);
    } finally {
      process.env.LANDING_REDIRECT = '1';
    }
  });

  test("landing_redirect='0': app host serves /book and /m locally again", async () => {
    process.env.LANDING_REDIRECT = '0';
    try {
      const b = await appHost('/book/consult');
      expect(b.status).toBe(200);
      expect((await b.json()).probe).toBe('BOOKSHELL');
      const m = await appHost('/m/' + 'f'.repeat(32));
      expect(m.status).toBe(200);
      expect((await m.json()).probe).toBe('MANAGESHELL');
    } finally {
      process.env.LANDING_REDIRECT = '1';
    }
  });

  test('no public host: booking/manage behave exactly as pre-slice on both hosts', async () => {
    seedPublicHosts('');
    try {
      // 4lsg.com is now just an unknown host — no gate, no redirect, no header.
      const b = await landing('/book/consult');
      expect(b.status).toBe(200);
      expect((await b.json()).probe).toBe('BOOKSHELL');
      expect(b.headers.get('x-robots-tag')).toBeNull();
      const app = await appHost('/m/' + 'f'.repeat(32));
      expect(app.status).toBe(200);
      expect((await app.json()).probe).toBe('MANAGESHELL');
    } finally {
      seedPublicHosts('4lsg.com');
    }
  });

  test('no public host: 4lsg.com traffic falls through like any unknown host', async () => {
    seedPublicHosts('');
    try {
      const res = await landing('/login');
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('LOGIN');
    } finally {
      seedPublicHosts('4lsg.com');
    }
  });
});

// ── the no-cookie invariant ────────────────────────────────────────────────
describe('no response cookies anywhere (origin-bridge guard)', () => {
  test('codebase sets no cookies; nothing could ever be Domain=.4lsg.com scoped', () => {
    const roots = ['routes', 'lib', 'services'];
    const offenders = [];
    const scan = (file) => {
      const src = fs.readFileSync(file, 'utf8');
      // freelook.js READS set-cookie from an outbound PACER response and
      // forwards it OUT — it never sets one on our own responses.
      const isFreelook = file.endsWith('freelook.js');
      if (/\bres\.cookie\s*\(/.test(src)) offenders.push(`${file}: res.cookie(`);
      if (!isFreelook && /set-cookie/i.test(src)) offenders.push(`${file}: set-cookie`);
      if (/domain\s*[:=]\s*['"`]\.?4lsg\.com/i.test(src)) offenders.push(`${file}: domain-scoped cookie`);
    };
    for (const root of roots) {
      const walk = (dir) => {
        for (const e of fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })) {
          const rel = path.join(dir, e.name);
          if (e.isDirectory()) walk(rel);
          else if (e.name.endsWith('.js')) scan(path.join(__dirname, '..', rel));
        }
      };
      walk(root);
    }
    scan(path.join(__dirname, '..', 'server.js'));
    expect(offenders).toEqual([]);
  });
});


// ── task + decision action links (2026-08-17 slice) ────────────────────────
describe('task + decision action links on the landing host', () => {
  const TOK = 'abcdefghij1234567890';   // 20 chars, matches {10,40}

  test('GET /t/:token and /d/:token serve', async () => {
    expect(await (await landing(`/t/${TOK}`)).text()).toBe('TASKPAGE');
    expect(await (await landing(`/d/${TOK}`)).text()).toBe('DECISIONPAGE');
  });

  test('GET /d/:token/:value (confirm step) serves', async () => {
    expect(await (await landing(`/d/${TOK}/approve`)).text()).toBe('DECISIONCONFIRM');
  });

  test('GET /t/:token/status.svg serves (email badge)', async () => {
    const res = await landing(`/t/${TOK}/status.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/svg/);
  });

  test('the mutating POSTs serve on the landing host', async () => {
    for (const [p, probe] of [
      [`/t/${TOK}/complete`, 'TCOMPLETE'],
      [`/t/${TOK}/cancel`,   'TCANCEL'],
    ]) {
      const res = await landing(p, { method: 'POST' });
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('LOCK: POST /d/:token/respond is allowed — the :value pattern must not shadow it', async () => {
    // '/d/<tok>/respond' also matches D_VALUE_RE, which returns isRead
    // (false for POST). If the POST rule is ever reordered after it, the only
    // mutating decision route dies on the landing host. This is that guard.
    const res = await landing(`/d/${TOK}/respond`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await res.json()).probe).toBe('DRESPOND');
  });

  test('LOCK: all /t/ and /d/ paths are noindex (bearer token in the path)', async () => {
    const paths = [
      `/t/${TOK}`, `/t/${TOK}/status.svg`,
      `/d/${TOK}`, `/d/${TOK}/approve`,
    ];
    for (const p of paths) {
      expect((await landing(p)).headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }
  });

  test('app host 302s the HTML entry points to the landing host', async () => {
    for (const p of [`/t/${TOK}`, `/d/${TOK}`, `/d/${TOK}/approve`]) {
      const res = await appHost(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://4lsg.com' + p);
    }
  });

  test('LOCK: status.svg is NOT redirected — already embedded in sent emails', async () => {
    const res = await appHost(`/t/${TOK}/status.svg`);
    expect(res.status).toBe(200);
  });

  test('LOCK: the mutating POSTs never meet a 302 on the app host', async () => {
    for (const [p, probe] of [
      [`/t/${TOK}/complete`, 'TCOMPLETE'],
      [`/d/${TOK}/respond`,  'DRESPOND'],
    ]) {
      const res = await appHost(p, { method: 'POST' });
      expect(res.status).toBe(200);
      expect((await res.json()).probe).toBe(probe);
    }
  });

  test('a too-short token is not allowlisted (pattern is not a prefix match)', async () => {
    const res = await landing('/t/short');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(FIRM);
  });
});


// ── CTA links (2026-10-07, CTA arc S2 — ref/CTA_DESIGN.md §5.1) ────────────
// The /d/ LOCK set, mirrored for /c/: same three sets, same ordering hazard.
describe('CTA links on the landing host', () => {
  const TOK = 'Ab3dEfGh1jKlMn0pQr5tUv';   // 22-char base62 — the real mint shape

  test('GET /c/:token and /c/:token/:value (confirm step) serve', async () => {
    expect(await (await landing(`/c/${TOK}`)).text()).toBe('CTAPAGE');
    expect(await (await landing(`/c/${TOK}/spam`)).text()).toBe('CTACONFIRM');
  });

  test('LOCK: POST /c/:token/respond is allowed — the :value pattern must not shadow it', async () => {
    // '/c/<tok>/respond' also matches C_VALUE_RE, which returns isRead
    // (false for POST). Reorder C_POST_RE after it and the only mutating CTA
    // route dies on the landing host — the bug class /d/ was locked against.
    const res = await landing(`/c/${TOK}/respond`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await res.json()).probe).toBe('CRESPOND');
  });

  test('LOCK: the predicate itself — POST respond allowed, other /c/ POSTs and non-read methods denied', () => {
    const allowed = (path, method) => pageLanding._landingAllowed({ path, method });
    expect(allowed(`/c/${TOK}/respond`, 'POST')).toBe(true);
    expect(allowed(`/c/${TOK}`, 'GET')).toBe(true);
    expect(allowed(`/c/${TOK}`, 'HEAD')).toBe(true);
    expect(allowed(`/c/${TOK}/spam`, 'GET')).toBe(true);
    expect(allowed(`/c/${TOK}/spam`, 'POST')).toBe(false);     // only /respond mutates
    expect(allowed(`/c/${TOK}`, 'POST')).toBe(false);
    expect(allowed(`/c/${TOK}/respond`, 'PUT')).toBe(false);
    expect(allowed(`/c/${TOK}/respond`, 'DELETE')).toBe(false);
  });

  test('LOCK: every /c/ path is noindex (bearer token in the path) — the POST included', async () => {
    for (const p of [`/c/${TOK}`, `/c/${TOK}/spam`]) {
      expect((await landing(p)).headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }
    const post = await landing(`/c/${TOK}/respond`, { method: 'POST' });
    expect(post.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('LOCK: app host 302s the HTML entry points to the landing host (context_html never renders on the JWT origin)', async () => {
    for (const p of [`/c/${TOK}`, `/c/${TOK}/spam`]) {
      const res = await appHost(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://4lsg.com' + p);
    }
  });

  test('LOCK: POST /c/:token/respond never meets a 302 on the app host', async () => {
    const res = await appHost(`/c/${TOK}/respond`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await res.json()).probe).toBe('CRESPOND');
  });

  test('the SU management API stays dead on the landing host', async () => {
    const get = await landing('/api/cta');
    expect(get.status).toBe(302);
    expect(get.headers.get('location')).toBe(FIRM);
    const post = await landing('/api/cta', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(post.status).toBe(303);                 // POST dead-page → firm site
    expect(post.headers.get('location')).toBe(FIRM);
    expect(await post.text()).not.toContain('CTAMINT');
    expect(pageLanding._landingAllowed({ path: '/api/cta/1/executions', method: 'GET' })).toBe(false);
    expect(pageLanding._landingAllowed({ path: '/api/cta/1', method: 'PATCH' })).toBe(false);
  });

  test('a too-short token, or a three-segment path, is not allowlisted', async () => {
    for (const p of ['/c/short', `/c/${TOK}/spam/extra`]) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
  });
});

describe('email unsubscribe (/u/) on the landing host', () => {
  const TOK = 'Ab3dEfGh1jKlMn0pQr5tUv';   // 22-char base62 — the real mint shape
  const RFC = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' };

  test('GET /u/:token serves on the landing host, noindex', async () => {
    const res = await landing(`/u/${TOK}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('UNSUBPAGE');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('LOCK: the RFC 8058 one-click POST serves on the landing host — 200, NO Location (never a redirect)', async () => {
    const res = await landing(`/u/${TOK}`, RFC);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toBe('');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('LOCK: a multipart one-click POST passes the host gate too', async () => {
    const fd = new FormData();
    fd.append('List-Unsubscribe', 'One-Click');
    const res = await landing(`/u/${TOK}`, { method: 'POST', body: fd });
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  test('LOCK: the page form POST /u/:token/prefs serves on the landing host, noindex', async () => {
    const res = await landing(`/u/${TOK}/prefs`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=all' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('UNSUBPREFS');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  test('LOCK: the predicate itself — exactly GET/HEAD/POST on the page path, POST only on /prefs', () => {
    const allowed = (path, method) => pageLanding._landingAllowed({ path, method });
    expect(allowed(`/u/${TOK}`, 'GET')).toBe(true);
    expect(allowed(`/u/${TOK}`, 'HEAD')).toBe(true);
    expect(allowed(`/u/${TOK}`, 'POST')).toBe(true);
    expect(allowed(`/u/${TOK}/prefs`, 'POST')).toBe(true);
    expect(allowed(`/u/${TOK}/prefs`, 'GET')).toBe(false);
    expect(allowed(`/u/${TOK}`, 'PUT')).toBe(false);
    expect(allowed(`/u/${TOK}`, 'DELETE')).toBe(false);
    expect(allowed(`/u/${TOK}/other`, 'POST')).toBe(false);
    expect(allowed('/u/short', 'GET')).toBe(false);
    // The campaign test send's placeholder is token-shaped so that its link is
    // served here (a '.' in it used to end at the dead page, 2026-12-20).
    const { TEST_SEND_TOKEN } = require('../services/campaignService');
    expect(allowed(`/u/${TEST_SEND_TOKEN}`, 'GET')).toBe(true);
    expect(allowed(`/u/${TEST_SEND_TOKEN}`, 'POST')).toBe(true);
    expect(allowed('/u', 'GET')).toBe(false);
  });

  test('LOCK: app host 302s the GET to the landing host, path intact', async () => {
    const res = await appHost(`/u/${TOK}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`https://4lsg.com/u/${TOK}`);
  });

  test('LOCK: neither POST ever meets a redirect on the app host (RFC 8058 forbids it)', async () => {
    const one = await appHost(`/u/${TOK}`, RFC);
    expect(one.status).toBe(200);
    expect(one.headers.get('location')).toBeNull();
    const form = await appHost(`/u/${TOK}/prefs`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=all' });
    expect(form.status).toBe(200);
    expect(await form.text()).toBe('UNSUBPREFS');
  });

  test('a SECONDARY landing host serves the one-click POST in place (canonicalizing moves GETs only)', async () => {
    seedPublicHosts('4lsg.com,www.4lsg.com');
    try {
      const res = await onHost('www.4lsg.com', `/u/${TOK}`, RFC);
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
      const page = await onHost('www.4lsg.com', `/u/${TOK}`);
      expect(page.status).toBe(302);
      expect(page.headers.get('location')).toBe(`https://4lsg.com/u/${TOK}`);
    } finally {
      seedPublicHosts('4lsg.com');
    }
  });

  test('a too-short token, or a three-segment path, is not allowlisted (dead end)', async () => {
    for (const p of ['/u/short', `/u/${TOK}/prefs/extra`]) {
      const res = await landing(p);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(FIRM);
    }
  });
});

// ── hosts-routes S3a: the redirect is a per-host flag ──────────────────────
// A public host canonicalizes GET / HEAD only when its `hosts` row carries
// redirect_to_primary. One with the flag off is a public host like any other
// — gated by the same allowlist — that answers in place.
describe('a public host redirects to the primary only when its row says so', () => {
  const HOSTS = [
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0 },
    { id: 2, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1 },
    { id: 3, hostname: 'stay.4lsg.com', is_primary: 0, redirect_to_primary: 0 },
  ];
  beforeEach(() => seedPublicHosts(HOSTS));
  afterEach(() => seedPublicHosts('4lsg.com'));
  const stay = (p, opts) => onHost('stay.4lsg.com', p, opts);

  test('flag off: an allowlisted path is served in place — no redirect', async () => {
    const page = await stay('/p/mypage?x=1');
    expect([page.status, page.headers.get('location')]).toEqual([200, null]);
    expect(await page.text()).toContain('MYPAGE');
    const book = await stay('/b/consult');
    expect([book.status, book.headers.get('location')]).toEqual([200, null]);
    expect(await book.json()).toEqual({ probe: 'BOOKSHELL', slug: 'consult' });
    expect(book.headers.get('x-robots-tag')).toBe('noindex, nofollow');   // step 2 ran: the allowlist's own header
    const head = await stay('/p/mypage', { method: 'HEAD' });
    expect([head.status, head.headers.get('location')]).toEqual([200, null]);
  });

  test('flag off: a root-slug page serves in place too', async () => {
    const res = await stay('/mypage');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('MYPAGE');
  });

  test('flag off is still GATED: the app surface dead-ends there, it is never served', async () => {
    for (const p of ['/login', '/api/firm-data', '/', '/settings']) {
      const res = await stay(p);
      expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, FIRM]);
    }
    const post = await stay('/login', { method: 'POST' });
    expect([post.status, post.headers.get('location')]).toEqual([303, FIRM]);
  });

  test('flag on: the same paths 302 to the primary, query intact; POST is answered in place', async () => {
    for (const p of ['/p/mypage?x=1', '/b/consult', '/mypage', '/login']) {
      const res = await onHost('www.4lsg.com', p);
      expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, 'https://4lsg.com' + p]);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const post = await onHost('www.4lsg.com', '/p/mypage', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
    expect([post.status, post.headers.get('location')]).toEqual([303, '/p/mypage?submitted=1']);
  });

  test('the primary never redirects to itself, even if its own row carries the flag', async () => {
    seedPublicHosts([{ ...HOSTS[0], redirect_to_primary: 1 }, HOSTS[1]]);
    const res = await landing('/p/mypage');
    expect([res.status, res.headers.get('location')]).toEqual([200, null]);
  });

  test('the app host redirects the migrated surface to the PRIMARY, whichever row is listed first by id', async () => {
    seedPublicHosts([
      { id: 1, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1 },
      { id: 2, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0 },
    ]);
    const res = await appHost('/p/mypage?x=1');
    expect([res.status, res.headers.get('location')]).toEqual([302, 'https://4lsg.com/p/mypage?x=1']);
  });

  test('a page on a host that serves in place is noindex unless the address is the host\'s site', async () => {
    // (host_routes rows 50/51 sit on go.4lsg.com: the root is_site, /offer not)
    seedPublicHosts([HOSTS[0], { id: 4, hostname: 'go.4lsg.com', is_primary: 0, redirect_to_primary: 0 }]);
    const site = await onHost('go.4lsg.com', '/');
    expect([site.status, site.headers.get('x-robots-tag')]).toEqual([200, null]);
    const offer = await onHost('go.4lsg.com', '/offer');
    expect([offer.status, offer.headers.get('x-robots-tag')]).toEqual([200, 'noindex, nofollow']);
  });
});

// ── the document-request page ──────────────────────────────────────────────
describe('the document-request page on a public host', () => {
  const post = (p) => landing(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  test('the page and its four routes reach the app, each by its own method, and none is indexed', async () => {
    const page = await landing('/docReq?case=AB12CD34');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('DOCREQPAGE');
    expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const list = await landing('/api/public/docs/AB12CD34');
    expect((await list.json()).probe).toBe('DOCSGET');
    expect(list.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const head = await landing('/docReq?case=AB12CD34', { method: 'HEAD' });
    expect(head.status).toBe(200);
    for (const [p, probe] of [['/api/public/get-upload-link', 'DOCSLINK'], ['/api/public/upload-landed', 'DOCSLANDED'], ['/api/public/upload-complete', 'DOCSDONE']]) {
      const res = await post(p);
      expect([p, res.status]).toEqual([p, 200]);
      expect((await res.json()).probe).toBe(probe);
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }
  });

  test('nothing beside them: the wrong method, a sibling path, the file by its own name — the dead end, never the app', async () => {
    const dead = [
      ['POST', '/docReq'], ['GET', '/docReq.html'], ['GET', '/docReq/x'], ['GET', '/docreq'],
      ['POST', '/api/public/docs/AB12CD34'], ['GET', '/api/public/docs/AB12CD34/x'], ['GET', '/api/public/docs'],
      ['GET', '/api/public/get-upload-link'], ['GET', '/api/public/upload-landed'], ['GET', '/api/public/upload-complete'],
      ['POST', '/api/public/other'], ['GET', '/api/public/other'],
      ['GET', '/docReq/'], ['GET', '/api/public/docs/AB12CD34/'], ['POST', '/api/public/upload-complete/x'], ['POST', '/api/public/get-upload-link/'],
    ];
    for (const [m, p] of dead) {
      const res = m === 'POST' ? await post(p) : await landing(p);
      expect([m, p, res.status]).toEqual([m, p, m === 'POST' ? 303 : 302]);   // the dead end answers a POST with 303
      expect(res.headers.get('location')).toBe(FIRM);
      expect(await res.text()).not.toMatch(/LEAK|DOCS|DOCREQPAGE/);
    }
  });
});
