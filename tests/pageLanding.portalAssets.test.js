// tests/pageLanding.portalAssets.test.js
//
/**
 * Portal-host SUBRESOURCE GUARD (hosts-routes S4d) — the portal's twin of
 * tests/pageLanding.landingAssets.test.js.
 *
 * On a portal host (a `hosts` row with role 'portal') routes/pageLanding.js
 * answers 404 to every path that is not on portalAllowed()'s list. A portal
 * page that starts to load /theme.css, or to call an API outside
 * /api/portal/, keeps working on the app host and breaks only on the portal
 * host — where no staff member ever looks. This test reads the files the
 * portal host serves (public/portal/*), pulls out every same-origin URL they
 * name, and holds each against the real predicate.
 *
 * WHAT IS READ
 *   · every src= / href= / action= attribute with a literal value;
 *   · every quoted string that starts with '/' (a fetch, an apiCall, a
 *     location assignment, a prefix a URL is then built on);
 *   · every quoted string naming a relative *.html / *.js / *.css file
 *     (login.html, docs.html?id=) — resolved against /portal/.
 * A URL built at runtime is checked as far as its literal prefix goes:
 * '/api/portal/cases/' + id passes because the prefix is the portal's API.
 *
 * WHAT IS NOT, said plainly:
 *   · URLs that arrive as DATA: a portal card's link, the branding logo /
 *     favicon / logo link (settings), a document upload URL. An absolute
 *     http(s) one is unaffected. A site-relative one is the portal host's to
 *     answer: /portal/… and /api/portal/… are served, a short link (/r/…)
 *     and the migrated public paths are sent to the public host
 *     (tests/pageLanding.portalHost.test.js), anything else is a 404 there.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const pageLanding = require('../routes/pageLanding');
const portalAllowed = pageLanding._portalAllowed;

const DIR = path.join(__dirname, '..', 'public', 'portal');
const FILES = fs.readdirSync(DIR).filter((f) => /\.(html|js|css)$/.test(f)).sort();

// Quoted strings that begin with '/' and are NOT a URL of their own — each
// one read in the file and explained. A string no longer in its file fails
// the test below, so this list cannot outlive what it excuses.
const NOT_A_URL = {
  // docs.html builds every call on apiBase() = '/api/portal/cases/' + id + '/docs' (asserted below)
  'docs.html': ['/docs', '/upload-link', '/upload-complete', '/upload-landed'],
  // portal.js: `charAt(0) === '/'`, the single-slash test on the branding logo link
  'portal.js': ['/'],
};

const allowed = (url, method) => portalAllowed({ path: url.split(/[?#]/)[0], method, headers: {}, query: {} });

/** Every same-origin URL (or URL prefix) a file names: { url, how }. */
function referencesOf(src) {
  const out = [];
  const seen = new Set();
  const add = (url, how) => { const k = how + ' ' + url; if (!seen.has(k)) { seen.add(k); out.push({ url, how }); } };
  let m;
  // attributes with a literal value
  const attr = /\b(src|href|action)\s*=\s*(["'])([^"']*)\2/gi;
  while ((m = attr.exec(src))) {
    const v = m[3].trim();
    if (!v || v === "'" || /^(#|data:|mailto:|tel:|https?:|\/\/)/i.test(v)) continue;
    add(v.startsWith('/') ? v : '/portal/' + v, 'attr');
  }
  // quoted strings that start with one '/': a same-origin path or the prefix of one
  // (closed by its own quote, or cut by a template's ${ — URL characters only,
  // so a regex literal after a quote, "/g, is not read as one)
  const abs = /(["'`])(\/(?!\/)[A-Za-z0-9_\-./?=&%:~+]*)(?:\1|\$\{)/g;
  while ((m = abs.exec(src))) add(m[2], 'string');
  // quoted relative file names (a location assignment, an href built in JS)
  const rel = /(["'`])([A-Za-z0-9_-]+\.(?:html|js|css))(\?[^"'`]*)?\1?/g;
  while ((m = rel.exec(src))) add('/portal/' + m[2], 'relative');
  return out;
}

describe('the files a portal host serves', () => {
  test('are the ones this guard knows, and every page loads only the relative portal.js', () => {
    expect(FILES).toEqual(['callback.html', 'case.html', 'cases.html', 'docs.html', 'home.html', 'index.html', 'login.html', 'portal.js']);
    for (const f of FILES.filter((x) => x.endsWith('.html'))) {
      const src = fs.readFileSync(path.join(DIR, f), 'utf8');
      const scripts = [...src.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']*)["']/gi)].map((x) => x[1]);
      const sheets = [...src.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']*)["']/gi)].map((x) => x[1]);
      expect([f, scripts.filter((s) => s !== 'portal.js'), sheets]).toEqual([f, [], []]);
    }
    // no stylesheet reaches out either
    for (const f of FILES) expect([f, /@import|url\(\s*["']?\//.test(fs.readFileSync(path.join(DIR, f), 'utf8'))]).toEqual([f, false]);
  });

  test('every file is itself served there', () => {
    for (const f of FILES) expect([f, allowed('/portal/' + f, 'GET')]).toEqual([f, true]);
  });

  test.each(FILES)('%s: every same-origin URL it names is one a portal host answers', (f) => {
    const refs = referencesOf(fs.readFileSync(path.join(DIR, f), 'utf8'));
    const excused = NOT_A_URL[f] || [];
    const refused = refs.filter((r) => !(allowed(r.url, 'GET') || allowed(r.url, 'POST')) && !(r.how === 'string' && excused.includes(r.url)));
    expect(refused).toEqual([]);
    for (const x of excused) expect([x, refs.some((r) => r.how === 'string' && r.url === x)]).toEqual([x, true]);
    // a relative file it names must exist: a typo is a 404 on every host
    for (const r of refs.filter((x) => /^\/portal\/[^/?#]+\.(html|js|css)/.test(x.url))) {
      expect([r.url, fs.existsSync(path.join(DIR, r.url.split(/[?#]/)[0].slice('/portal/'.length)))]).toEqual([r.url, true]);
    }
  });

  test('docs.html: the suffixes ride apiBase(), which is the portal\'s API', () => {
    const src = fs.readFileSync(path.join(DIR, 'docs.html'), 'utf8');
    expect(src).toMatch(/function apiBase\(\) \{\s*return '\/api\/portal\/cases\/' \+ encodeURIComponent\(caseId\) \+ '\/docs';\s*\}/);
    for (const s of ['/upload-link', '/upload-complete', '/upload-landed']) expect(src).toContain("apiBase() + '" + s + "'");
    for (const s of ['', '/upload-link', '/upload-complete', '/upload-landed']) expect(allowed('/api/portal/cases/12/docs' + s, 'POST')).toBe(true);
  });

  test('the scan sees what it is for', () => {
    const all = FILES.flatMap((f) => referencesOf(fs.readFileSync(path.join(DIR, f), 'utf8')).map((r) => r.url));
    for (const u of ['/api/portal/branding', '/api/portal/request-pin', '/api/portal/verify-pin', '/api/portal/home', '/api/portal/cases',
      '/api/portal/cases/', '/api/portal/callback', '/api/portal/logout', '/portal/login.html', '/portal/home.html', '/portal/portal.js', '/portal/cases.html']) {
      expect(all).toContain(u);
    }
    const probe = referencesOf('<img src="/img/x.png"><a href="page.html?x=1">a</a><script>fetch("/api/firm-data"); location.href = \'/login\'; var u = `/api/x/` + id; var c = "cases.html";</script>');
    expect([...new Set(probe.map((r) => r.url))].sort()).toEqual(['/api/firm-data', '/api/x/', '/img/x.png', '/login', '/portal/cases.html', '/portal/page.html', '/portal/page.html?x=1'].sort());
    for (const u of ['/img/x.png', '/api/firm-data', '/login', '/api/x/', '/theme.css', '/scripts.js', '/api/portal-access-admin/x']) expect([u, allowed(u, 'GET') || allowed(u, 'POST')]).toEqual([u, false]);
  });
});
