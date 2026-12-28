// tests/leadsL1.preview.test.js
//
/**
 * Leads L1 (a) — the link preview of a booking link and a manage link.
 *
 * A messages app or a chat previews a texted link from the page's static
 * <head> alone. lib/shellMeta.js writes that head on the SERVER:
 *
 *   GET /book/:slug, /b/:slug   an ACTIVE view → its title, description, the
 *                               Open Graph tags, the canonical link and its
 *                               brand's tab icon. An unknown or inactive slug,
 *                               or anything that cannot be read → the file,
 *                               byte for byte, sent as it always was.
 *   a pinned booking address    the same, over the shell lib/bookShell.js
 *                               already named the view in
 *   GET /m/:token, /m           a brand's appointment or address → the brand's
 *                               name in the title and its tab icon. The firm's
 *                               → the file, byte for byte. Never the token,
 *                               never anything of the appointment.
 *
 * Held here:
 *   - every value is escaped: a staff-authored title cannot leave <title> or
 *     its attribute, and a `$` in it is text
 *   - og:url / canonical name the host only when it is one of the app's own
 *     (an active public row of `hosts`, or the app host) — a host a request
 *     merely claims is never written — and never carry the query (?c=)
 *   - the token reaches SQL only as a string of the token's shape
 *
 * The database is a scripted stand-in that THROWS on a statement it does not
 * know (no pool is reached; 127.0.0.1:3306 is production on a dev machine).
 * jsdom reads the result as a browser would; nothing here is a layout claim.
 *
 * Mutation-checked by jest's exit code (leads L1 report).
 *
 * Run: npx jest tests/leadsL1.preview.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM, VirtualConsole } = require('jsdom');

jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const shellMeta = require('../lib/shellMeta');
const bookShell = require('../lib/bookShell');
const brandService = require('../services/brandService');
const frontDoor = require('../lib/frontDoor');
const { BRAND, primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');
const booking = require('../routes/booking');
const manage = require('../routes/manage');

const BOOK_FILE = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');
const MANAGE_FILE = fs.readFileSync(path.join(__dirname, '..', 'public', 'manage.html'), 'utf8');
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';          // a placeholder of the 22-character shape, not a real one
const FIRM_TOKEN = 'ZyXwVuTsRqPoNmLkJiHgFe';

const HOSTS = [
  { id: 1, hostname: 'pub.firm.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
];

const VIEWS = {
  mediate: { title: 'Book a Mediation', subtitle: 'A calm first conversation, by video.', logo_url: null, brand_id: 3 },
  consult: { title: 'Free Consultation', subtitle: null, logo_url: 'https://firm.example/consult.png', brand_id: null },
  plain:   { title: 'Talk to us', subtitle: '', logo_url: '/relative/logo.png', brand_id: null },
};
const VIEW_SQL = 'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1';   // leads L1b: the whole row, so a share image is read where the column exists
const APPT_SQL = 'SELECT brand_id FROM appts WHERE appt_manage_token = ? LIMIT 1';

function makeDb({ views = VIEWS, brands = { 3: BRAND }, appts = { [TOKEN]: 3, [FIRM_TOKEN]: null }, fail = null } = {}) {
  const sql = [];
  const params = [];
  return {
    sql, params,
    query: async (text, p = []) => {
      const flat = String(text).replace(/\s+/g, ' ').trim();
      sql.push(flat); params.push(p);
      if (fail && fail.test(flat)) throw new Error('scripted failure');
      if (flat === VIEW_SQL) return [views[p[0]] ? [{ ...views[p[0]] }] : []];
      if (flat === 'SELECT * FROM brands WHERE id = ? LIMIT 1') return [brands[p[0]] ? [structuredClone(brands[p[0]])] : []];
      if (flat === APPT_SQL) return [p[0] in appts ? [{ brand_id: appts[p[0]] }] : []];
      throw new Error('unscripted statement: ' + flat);
    },
  };
}

// tenant: what server.js puts on every request (the entry) — the host's kind is judged for it
const reqFor = (host, urlPath = '/book/mediate', headers = {}) => ({ headers: { host, ...headers }, hostname: host, path: urlPath, tenant: require('../lib/tenant').implicit() });
const headOf = (html) => new JSDOM(html).window.document.head;
const metaOf = (html) => Object.fromEntries([...headOf(html).querySelectorAll('meta[property], meta[name]')]
  .map((m) => [m.getAttribute('property') || m.getAttribute('name'), m.getAttribute('content')]));
const iconsOf = (html) => [...headOf(html).querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map((l) => [l.getAttribute('rel'), l.getAttribute('href')]);
const canonicalOf = (html) => { const l = headOf(html).querySelector('link[rel="canonical"]'); return l ? l.getAttribute('href') : null; };
const FIRM_ICONS = iconsOf(BOOK_FILE);

let db;
let server;
let base;
beforeAll(async () => {
  delete process.env.FRONT_DOOR_MODE;
  const app = express();
  app.use((req, _res, next) => { req.db = db; req.tenant = require('../lib/tenant').implicit(); next(); });
  app.use(booking);
  app.use(manage);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); resetFirm(); });
beforeEach(async () => {
  brandService.invalidate();
  await primeFirm();
  seedPublicHosts(HOSTS);
  frontDoor._test({ reset: true });
  db = makeDb();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const page = async (urlPath, host) => {
  const res = await fetch(base + urlPath, { headers: host ? { 'x-original-host': host } : {}, signal: AbortSignal.timeout(8000) });
  return { status: res.status, text: await res.text(), type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), etag: res.headers.get('etag') };
};

// ─────────────────────────────────────────────────────────────────────────────
describe('the two files are the ones lib/shellMeta.js was written for', () => {
  test.each([['book.html', BOOK_FILE, 'Book an Appointment'], ['manage.html', MANAGE_FILE, 'Manage Your Appointment']])(
    '%s: one <title> line at the margin, one run of three tab-icon links, no preview tag of its own', (_n, src, title) => {
      expect(src.match(/^<title>[^<\n]*<\/title>\n/gm)).toEqual([`<title>${title}</title>\n`]);
      expect(src.match(/(?:^<link rel="(?:icon|apple-touch-icon)"[^>\n]*>\n)+/gm)).toHaveLength(1);
      expect(iconsOf(src)).toHaveLength(3);
      expect(src).not.toMatch(/og:|twitter:|rel="canonical"|name="description"/);
    });

  test('a file whose parts are not where expected is not half-written: null', () => {
    const args = { title: 'T', description: 'D', url: 'https://pub.firm.example/book/x' };
    expect(shellMeta.bookHtml(BOOK_FILE.replace('<title>Book an Appointment</title>\n', ''), args)).toBeNull();
    expect(shellMeta.bookHtml(BOOK_FILE.replace('</head>', '<title>Second</title>\n</head>'), args)).toBeNull();
    expect(shellMeta.bookHtml(BOOK_FILE.replace(/^<link rel="(?:icon|apple-touch-icon)"[^>\n]*>\n/gm, ''), args)).toBeNull();
    expect(shellMeta.manageHtml(MANAGE_FILE.replace('<title>Manage Your Appointment</title>\n', ''), { name: 'X' })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the booking shell of an active view', () => {
  test('a brand\'s view on the brand\'s host: its title, words, picture, address and tab icon', async () => {
    const html = await shellMeta.book(reqFor('vmc.example'), db, 'mediate');
    expect(headOf(html).querySelector('title').textContent).toBe('Book a Mediation');
    expect(metaOf(html)).toMatchObject({
      description: 'A calm first conversation, by video.',
      'og:type': 'website',
      'og:title': 'Book a Mediation',
      'og:description': 'A calm first conversation, by video.',
      'og:image': 'https://vmc.example/logo.png',           // the view has none: its brand's
      'og:url': 'https://vmc.example/book/mediate',
      'twitter:card': 'summary',
    });
    expect(canonicalOf(html)).toBe('https://vmc.example/book/mediate');
    // the brand's icon INSTEAD of the built-in ones: nothing of another site is loaded first
    expect(iconsOf(html)).toEqual([['icon', 'https://vmc.example/favicon.ico'], ['apple-touch-icon', 'https://vmc.example/favicon.ico']]);
    expect(html).not.toContain(FIRM_ICONS[0][1]);
    // what the page itself relies on is still there, once
    expect(metaOf(html)).toMatchObject({ viewport: 'width=device-width, initial-scale=1.0', referrer: 'strict-origin' });
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.slice(html.indexOf('</head>'))).toBe(BOOK_FILE.slice(BOOK_FILE.indexOf('</head>')));   // the body and script: untouched
  });

  test('the firm\'s view: its own logo, the firm\'s name in the words when it has no subtitle, the built-in icons kept', async () => {
    const html = await shellMeta.book(reqFor('pub.firm.example', '/b/consult'), db, 'consult');
    expect(headOf(html).querySelector('title').textContent).toBe('Free Consultation');
    expect(metaOf(html)).toMatchObject({
      description: 'Book an appointment with Firm LLP.', 'og:description': 'Book an appointment with Firm LLP.',
      'og:image': 'https://firm.example/consult.png', 'og:url': 'https://pub.firm.example/b/consult',
    });
    expect(iconsOf(html)).toEqual(FIRM_ICONS);
    expect(db.sql).toEqual([VIEW_SQL]);                    // no brand: one statement
  });

  test('a brand\'s view with no subtitle is "with <the brand>", and a brand with no icon keeps the built-in ones', async () => {
    db = makeDb({ views: { mediate: { ...VIEWS.mediate, subtitle: null } }, brands: { 3: { ...BRAND, favicon_url: null } } });
    const html = await shellMeta.book(reqFor('vmc.example'), db, 'mediate');
    expect(metaOf(html).description).toBe('Book an appointment with Mediation Center.');
    expect(iconsOf(html)).toEqual(FIRM_ICONS);
  });

  test('a logo that is not an absolute http(s) URL is no og:image', async () => {
    const html = await shellMeta.book(reqFor('pub.firm.example', '/book/plain'), db, 'plain');
    expect('og:image' in metaOf(html)).toBe(false);
    for (const bad of ['javascript:alert(1)', '//x.example/a.png', 'data:image/png;base64,AAAA', 'https://x.example/a b.png', 'https://x.example/"a".png']) {
      db = makeDb({ views: { plain: { ...VIEWS.plain, logo_url: bad } } });
      expect([bad, 'og:image' in metaOf(await shellMeta.book(reqFor('pub.firm.example', '/book/plain'), db, 'plain'))]).toEqual([bad, false]);
    }
  });

  test('a brand that cannot be read costs its logo and icon, never the page', async () => {
    db = makeDb({ fail: /FROM brands/ });
    const html = await shellMeta.book(reqFor('vmc.example'), db, 'mediate');
    expect(headOf(html).querySelector('title').textContent).toBe('Book a Mediation');
    expect('og:image' in metaOf(html)).toBe(false);
    expect(iconsOf(html)).toEqual(FIRM_ICONS);
  });

  test.each([
    ['unknown slug', 'nobody'],
    ['a slug outside the slug charset', 'a b'],
    ['a slug outside the slug charset (markup)', '"><script>'],
    ['not a string', ['mediate']],
    ['empty', ''],
  ])('%s → null (the caller sends the file)', async (_n, slug) => {
    expect(await shellMeta.book(reqFor('vmc.example'), db, slug)).toBeNull();
  });
  test('only a string of the slug\'s shape reaches SQL', async () => {
    for (const slug of ['a b', ['mediate'], '', null, undefined, 5, { toString: () => 'mediate' }]) await shellMeta.book(reqFor('vmc.example'), db, slug);
    expect(db.sql).toEqual([]);
  });
  test('a view that cannot be read, or no database at all → null, and nothing is thrown', async () => {
    db = makeDb({ fail: /FROM booking_views/ });
    await expect(shellMeta.book(reqFor('vmc.example'), db, 'mediate')).resolves.toBeNull();
    await expect(shellMeta.book(reqFor('vmc.example'), undefined, 'mediate')).resolves.toBeNull();
    await expect(shellMeta.book(undefined, makeDb(), 'mediate')).resolves.toEqual(expect.stringContaining('og:title'));   // no request: no address, the rest written
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('staff-authored text cannot leave its tag or its attribute', () => {
  const EVIL_TITLE = 'x</title><script>window.__pwn=1</script><meta name="a" content="';
  const EVIL_SUB = '"><img src=x onerror="window.__pwn=2"> \'single\' & <b>bold</b> $& $1 $` $\'';

  test('a title and subtitle of markup are text: no element is added, nothing runs', async () => {
    db = makeDb({ views: { mediate: { ...VIEWS.mediate, title: EVIL_TITLE, subtitle: EVIL_SUB } } });
    const html = await shellMeta.book(reqFor('vmc.example'), db, 'mediate');
    // the page's own script runs too (its fetch fails quietly here); what matters is that nothing ELSE does
    const dom = new JSDOM(html, { runScripts: 'dangerously', virtualConsole: new VirtualConsole() });
    const head = dom.window.document.head;
    expect(dom.window.__pwn).toBeUndefined();
    expect(head.querySelector('title').textContent).toBe(EVIL_TITLE);
    expect(head.querySelector('meta[property="og:title"]').getAttribute('content')).toBe(EVIL_TITLE);
    const sub = EVIL_SUB.replace(/\s+/g, ' ');
    expect(head.querySelector('meta[name="description"]').getAttribute('content')).toBe(sub);
    expect(head.querySelector('meta[property="og:description"]').getAttribute('content')).toBe(sub);
    // exactly the elements the real page has, plus the preview tags — no <img>, no second <script>, no stray <meta>
    const count = (d, sel) => d.querySelectorAll(sel).length;
    const real = new JSDOM(BOOK_FILE).window.document;
    expect(count(dom.window.document, 'script')).toBe(count(real, 'script'));
    expect(count(dom.window.document, 'img')).toBe(count(real, 'img'));
    expect(count(head, 'meta')).toBe(count(real.head, 'meta') + 7);
    expect(count(head, 'meta[name="a"]')).toBe(0);
    dom.window.close();
  });

  test('the five characters are escaped wherever a value is written', () => {
    expect(shellMeta.esc('&<>"\'')).toBe('&amp;&lt;&gt;&quot;&#39;');
    const html = shellMeta.bookHtml(BOOK_FILE, { title: 'A & B "C" <D> \'E\'', description: 'A & B "C" <D> \'E\'', image: 'https://x.example/a.png?a=1&b=2', url: 'https://pub.firm.example/book/x', favicon: 'https://x.example/i.ico?a=1&b=2' });
    const head = html.slice(0, html.indexOf('<style>'));
    expect(head).toContain('<title>A &amp; B &quot;C&quot; &lt;D&gt; &#39;E&#39;</title>');
    expect(head).toContain('<meta property="og:title" content="A &amp; B &quot;C&quot; &lt;D&gt; &#39;E&#39;">');
    expect(head).toContain('<meta property="og:image" content="https://x.example/a.png?a=1&amp;b=2">');
    expect(head).toContain('<link rel="icon" href="https://x.example/i.ico?a=1&amp;b=2">');
    expect(head.replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/content="[^"]*[<>][^"]*"/);
  });

  test('a brand\'s name of markup in the manage title is text', () => {
    const html = shellMeta.manageHtml(MANAGE_FILE, { name: '</title><script>window.__pwn=3</script>', favicon: 'https://x.example/"><script>window.__pwn=4</script>' });
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    expect(dom.window.document.head.querySelector('title').textContent).toBe('Manage Your Appointment | </title><script>window.__pwn=3</script>');
    expect(dom.window.document.querySelectorAll('script').length).toBe(new JSDOM(MANAGE_FILE).window.document.querySelectorAll('script').length);
    expect(iconsOf(html)).toEqual(iconsOf(MANAGE_FILE));   // not a URL this writes: the built-in icons stay
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('og:url and canonical: the host the request was served on, when it is the app\'s own', () => {
  const urlOf = async (req) => { const html = await shellMeta.book(req, db, 'mediate'); return [metaOf(html)['og:url'] || null, canonicalOf(html)]; };

  test.each([
    ['a brand\'s public host', reqFor('vmc.example'), 'https://vmc.example/book/mediate'],
    ['the firm\'s public host, the /b/ alias', reqFor('pub.firm.example', '/b/mediate'), 'https://pub.firm.example/b/mediate'],
    ['the app host (the app_url setting)', reqFor('app.firm.example'), 'https://app.firm.example/book/mediate'],
    ['upper case with a port', reqFor('VMC.example:443'), 'https://vmc.example/book/mediate'],
    ['a pinned address', reqFor('vmc.example', '/booknow'), 'https://vmc.example/booknow'],
  ])('%s', async (_n, req, want) => {
    expect(await urlOf(req)).toEqual([want, want]);
  });

  test.each([
    ['a host that is no row', reqFor('evil.example')],
    ['a name that only ends like a brand\'s', reqFor('evil-vmc.example')],
    ['no host', reqFor('')],
    ['a host of markup', reqFor('x"><script>alert(1)</script>.example')],
  ])('%s: no address is written — and the rest of the preview still is', async (_n, req) => {
    const html = await shellMeta.book(req, db, 'mediate');
    expect([metaOf(html)['og:url'] || null, canonicalOf(html)]).toEqual([null, null]);
    expect(metaOf(html)['og:title']).toBe('Book a Mediation');
    expect(html).not.toContain('evil');
    expect(html).not.toContain('alert(1)');
  });

  test('a header a client sent names a host only when the hosts table lists that host', async () => {
    // front door off: lib/frontDoor.hostOf reads x-original-host — a client can send it
    expect(await urlOf(reqFor('pub.firm.example', '/book/mediate', { 'x-original-host': 'evil.example' }))).toEqual([null, null]);
    expect(await urlOf(reqFor('evil.example', '/book/mediate', { 'x-original-host': 'vmc.example' })))
      .toEqual(['https://vmc.example/book/mediate', 'https://vmc.example/book/mediate']);
  });

  test('the query never reaches a tag (a prefill link carries the contact\'s token in ?c=), and an odd path writes none', async () => {
    const req = { ...reqFor('vmc.example'), url: '/book/mediate?c=' + TOKEN, originalUrl: '/book/mediate?c=' + TOKEN, query: { c: TOKEN } };
    const html = await shellMeta.book(req, db, 'mediate');
    expect(metaOf(html)['og:url']).toBe('https://vmc.example/book/mediate');
    expect(html).not.toContain(TOKEN);
    for (const p of ['/book/"><script>', '/book/a b', '/book/a?b', 'book', '']) {
      expect([p, await urlOf(reqFor('vmc.example', p))]).toEqual([p, [null, null]]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('GET /book/:slug and /b/:slug', () => {
  test.each([['/book/mediate'], ['/b/mediate']])('%s — an active view is sent with its preview, as html, revalidated', async (p) => {
    const r = await page(p, 'vmc.example');
    expect([r.status, r.type, r.cache]).toEqual([200, 'text/html; charset=utf-8', 'no-cache']);
    expect(metaOf(r.text)).toMatchObject({ 'og:title': 'Book a Mediation', 'og:url': 'https://vmc.example' + p, 'og:image': 'https://vmc.example/logo.png' });
    expect(headOf(r.text).querySelector('title').textContent).toBe('Book a Mediation');
    expect(r.text).toBe(await shellMeta.book(reqFor('vmc.example', p), makeDb(), 'mediate'));
  });

  test('an unknown or inactive slug: the file, byte for byte, sent as a file (as before)', async () => {
    const r = await page('/book/nobody', 'vmc.example');
    expect([r.status, r.text === BOOK_FILE, r.cache]).toEqual([200, true, 'public, max-age=0']);
    expect(r.etag).toBeTruthy();
    expect(db.sql).toEqual([VIEW_SQL]);
  });

  test('a view or brand that cannot be read: still the page — the file', async () => {
    db = makeDb({ fail: /FROM booking_views/ });
    const r = await page('/book/mediate', 'vmc.example');
    expect([r.status, r.text === BOOK_FILE]).toEqual([200, true]);
  });

  test('a slug outside the charset is the same 404 as before, and asks nothing', async () => {
    const r = await page('/book/' + encodeURIComponent('a b'), 'vmc.example');
    expect([r.status, r.text]).toEqual([404, 'Not found']);
    expect(db.sql).toEqual([]);
  });
});

describe('a pinned booking address', () => {
  test('the view named by lib/bookShell.js stays named, with the preview written over it', async () => {
    const pinned = bookShell.renderPinned('mediate', 'ditchurdebt');
    const html = await shellMeta.book(reqFor('vmc.example', '/booknow'), db, 'mediate', pinned);
    expect(metaOf(html)).toMatchObject({ 'yc-book-slug': 'mediate', 'yc-book-src': 'ditchurdebt', 'og:title': 'Book a Mediation', 'og:url': 'https://vmc.example/booknow' });
    expect(await shellMeta.book(reqFor('vmc.example', '/booknow'), db, 'nobody', pinned)).toBeNull();
  });

  test('routes/pageLanding.js serves a pin through it and falls back to the named shell (source pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
    expect(src).toContain("const shell = bookShell.renderPinned(pin.target, pin.src_tag);");
    expect(src).toContain("const branded = await require('../lib/shellMeta').book(req, db, pin.target, shell);");
    expect(src).toContain('.send(branded == null ? shell : branded);');
    expect(src.match(/bookShell\.renderPinned\(/g)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('GET /m/:token and /m', () => {
  test('a brand\'s appointment, on any host: the brand\'s name in the title and its tab icon — nothing else changes', async () => {
    const r = await page('/m/' + TOKEN, 'pub.firm.example');
    expect([r.status, r.type, r.cache]).toEqual([200, 'text/html; charset=utf-8', 'no-cache']);
    expect(headOf(r.text).querySelector('title').textContent).toBe('Manage Your Appointment | Mediation Center');
    expect(iconsOf(r.text)).toEqual([['icon', 'https://vmc.example/favicon.ico'], ['apple-touch-icon', 'https://vmc.example/favicon.ico']]);
    expect(r.text.slice(r.text.indexOf('<style>'))).toBe(MANAGE_FILE.slice(MANAGE_FILE.indexOf('<style>')));
    expect(db.sql).toEqual([APPT_SQL, 'SELECT * FROM brands WHERE id = ? LIMIT 1']);
    expect(db.params[0]).toEqual([TOKEN]);
  });

  test('nothing of the appointment and nothing of the token is written: no preview tag, no token', async () => {
    const r = await page('/m/' + TOKEN, 'vmc.example');
    expect(r.text).not.toContain(TOKEN);
    expect(r.text).not.toMatch(/og:|twitter:|rel="canonical"|name="description"/);
    expect(Object.keys(metaOf(r.text))).toEqual(Object.keys(metaOf(MANAGE_FILE)));
  });

  test('the firm\'s appointment — even opened on a brand\'s address — is the file, byte for byte', async () => {
    for (const host of ['pub.firm.example', 'vmc.example', 'app.firm.example']) {
      const r = await page('/m/' + FIRM_TOKEN, host);
      expect([host, r.status, r.text === MANAGE_FILE, r.cache]).toEqual([host, 200, true, 'public, max-age=0']);
    }
  });

  test('no appointment to read (an unknown token, no token): the address\'s brand, else the file', async () => {
    for (const p of ['/m/' + 'Q'.repeat(22), '/m']) {
      expect([p, headOf((await page(p, 'vmc.example')).text).querySelector('title').textContent]).toEqual([p, 'Manage Your Appointment | Mediation Center']);
      expect([p, (await page(p, 'pub.firm.example')).text === MANAGE_FILE]).toEqual([p, true]);
    }
  });

  test('the token is TEXT of the token\'s shape before it is a SQL parameter', async () => {
    for (const bad of ['short', 'x'.repeat(41), 'has space' + 'x'.repeat(13), '0', "' OR 1=1 --xxxxxxxxxxx"]) {
      const r = await page('/m/' + encodeURIComponent(bad), 'pub.firm.example');
      expect([bad, r.status, r.text === MANAGE_FILE]).toEqual([bad, 200, true]);
    }
    for (const bad of [[0], [TOKEN], 0, null, undefined, { toString: () => TOKEN }]) await shellMeta.manage(reqFor('pub.firm.example', '/m/x'), db, bad);
    expect(db.sql.filter((s) => s === APPT_SQL)).toEqual([]);
  });

  test('a database that fails, or a brand that cannot be read: the file', async () => {
    db = makeDb({ fail: /FROM appts/ });
    expect((await page('/m/' + TOKEN, 'pub.firm.example')).text === MANAGE_FILE).toBe(true);
    db = makeDb({ fail: /FROM brands/ });
    brandService.invalidate();
    expect((await page('/m/' + TOKEN, 'pub.firm.example')).text === MANAGE_FILE).toBe(true);
  });
});
