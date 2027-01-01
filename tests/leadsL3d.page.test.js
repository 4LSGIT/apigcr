// tests/leadsL3d.page.test.js
//
// Leads L3d-1: a landing page counts its visits and carries its source into a
// booking.
//
//   lib/pageBeacon.js       where the script goes in a document, and when a
//                           document is left exactly as stored
//   routes/pageLanding.js   every way a page is served carries the script;
//                           POST /p/:slug/visit stores the visit and gives ONE
//                           answer whatever happened
//   the script itself       run in jsdom on the page AS SERVED (the bytes the
//                           route sent), with the address a visitor would
//                           have: what it posts, and which links it rewrites
//
// The app is assembled in server.js order (host middleware → req.db → the
// router) over real sockets; hosts are named through x-original-host, the
// seam routes/pageLanding.js reads while front_door_mode is off. The database
// is a fake that logs every statement: no test here opens a connection.
// A real engine: tests/leadsL3d.mysql.test.js. A real browser has NOT run the
// script — jsdom does not navigate a frame, so that a frame whose address is
// rewritten loads once is not shown here.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { alert } = require('../lib/alerting');
const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const hostRouteService = require('../services/hostRouteService');
const svc = require('../services/pageVisitService');
const PV = require('../lib/pageVisit');
const B = require('../lib/pageBeacon');
const pageLanding = require('../routes/pageLanding');

const FIRM = 'https://firm-site.example';
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAA';            // a placeholder of the contact token's length, all upper case — not a real one
const CLICK = 'CLICKIDCLICKIDCLICKID';
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// ── the pages ──────────────────────────────────────────────────────────────
const FUNNEL_HTML = [
  '<!doctype html>', '<html lang="en">', '<head>', '<meta charset="utf-8">', '<title>Fresh start</title>', '</head>', '<body>',
  '<h1>FUNNEL</h1>',
  '<a id="book" href="/book/consult">Book</a>',
  '<a id="short" href="/b/consult#times">Book (short)</a>',
  `<a id="own" href="/b/consult?src=own-tag&c=${TOKEN}&utm_medium=email">Has its own</a>`,
  '<a id="clicked" href="/book/consult?gclid=KEEP">Already an ad click</a>',
  '<a id="about" href="/about">About</a>',
  '<a id="deep" href="/book/consult/extra">Not a booking page</a>',
  '<a id="away" href="https://other.example/book/consult">Another site</a>',
  '<a id="addr" href="/booknow" data-yc-carry>An address</a>',
  '<a id="addr-away" href="https://other.example/booknow" data-yc-carry>Another site, marked</a>',
  '<a id="mail" href="mailto:office@firm.example">Mail</a>',
  '<a id="none">No address</a>',
  '<iframe id="frame" src="/book/consult?embed=1"></iframe>',
  '<script>var closing = "</body></html>";</script>',
  '</body>', '</html>',
].join('\n');
const page = (id, slug, html, extra = {}) => ({ id, slug, status: 'live', hook_slug: null, thankyou_url: null, html, ...extra });
const PAGES = {
  funnel: page(11, 'funnel', FUNNEL_HTML),
  plain: page(12, 'plain', '<h1>PLAIN</h1><p>no doctype, no head</p>'),
  broken: page(13, 'broken', '<!doctype html><html lang="en'),
  draftpage: page(14, 'draftpage', '<!doctype html><h1>DRAFT</h1>', { status: 'draft' }),
  textid: page('15', 'textid', '<h1>T</h1>'),
  noid: page(null, 'noid', '<h1>N</h1>'),
};
const R = (id, host, p, target, extra = {}) => ({ id, host, path: p, kind: 'page', target, mode: 'serve', src_tag: null, is_site: 0, active: 1, ...extra });
const ROUTES = [
  R(1, '4lsg.com', '/offer', 'funnel'),
  R(2, 'go.client.example', '', 'funnel'),                       // a client's own domain, its root: not the group's primary
  R(3, 'go.client.example', '/site', 'funnel', { is_site: 1 }),
  R(4, '4lsg.com', '/draft-addr', 'draftpage'),
];
const HOSTS = [
  { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'go.client.example', role: 'public', is_primary: 0, redirect_to_primary: 0 },
  { id: 3, hostname: 'portal.vmc.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 7 },
];

/** The world: pages, addresses, the day keys and the visits. Every statement is logged as [sql, params]. */
function makeWorld({ fail = {} } = {}) {
  const world = { salt: null, visits: [], sent: [] };
  world.db = {
    query: async (sql, params = []) => {
      const f = flat(sql);
      world.sent.push([f, params]);
      if (/FROM host_routes WHERE active = 1/i.test(f)) return [ROUTES.filter((r) => r.active)];
      if (/FROM pages WHERE slug = \?/i.test(f)) {
        if (fail.page) throw new Error('page read down');
        const row = PAGES[String(params[0])];
        return [row ? [{ ...row }] : []];
      }
      if (/FROM brands WHERE id = \?/i.test(f)) return [[]];
      if (f === flat(svc.SALT_READ_SQL)) return [world.salt ? [{ salt: world.salt }] : []];
      if (f === flat(svc.SALT_MAKE_SQL)) { world.salt = world.salt || params[0]; return [{ affectedRows: 1 }]; }
      if (f === flat(svc.SALT_PURGE_SQL)) return [{ affectedRows: 0 }];
      if (f === flat(svc.INSERT_SQL)) {
        if (fail.insert) { const e = new Error("Table 'x.page_visits' doesn't exist"); e.code = 'ER_NO_SUCH_TABLE'; throw e; }
        const [token, kind, target_id, host, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash] = params;
        world.visits.push({ token, kind, target_id, host, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash });
        return [{ insertId: world.visits.length, affectedRows: 1 }];
      }
      throw new Error('unscripted statement: ' + f);
    },
  };
  return world;
}

let server; let base; let world; let ipN = 0;
const ip = () => `10.41.${Math.floor(++ipN / 250)}.${ipN % 250}`;
beforeAll((done) => {
  seedPublicHosts(HOSTS);
  process.env.LANDING_REDIRECT = '1';
  process.env.FIRM_URL = FIRM;
  firmConfig._test({ resetCache: true });
  hostRouteService._reset();
  const app = express();
  app.use(express.json({ limit: '10mb' }));          // server.js's own limit
  app.use(express.urlencoded({ extended: true }));
  app.use(pageLanding.pageHostMiddleware({ getDb: () => world.db }));
  app.use((req, _res, next) => { req.db = world.db; next(); });
  app.use(pageLanding);
  app.use((req, res) => res.status(404).send('NO ROUTE'));          // anything no router answers
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  delete process.env.LANDING_REDIRECT;
  delete process.env.FIRM_URL;
  resetPublicHosts();
  server.closeAllConnections();
  server.close(done);
});
beforeEach(() => { world = makeWorld(); alert.mockClear(); });

const get = (host, p, method = 'GET') => fetch(base + p, { method, redirect: 'manual', headers: { 'x-original-host': host } });
function report(host, slugPath, body, { headers = {}, raw } = {}) {
  return fetch(base + slugPath, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', 'x-original-host': host, 'x-forwarded-for': ip(), 'user-agent': 'L3d-Test/1.0', ...headers },
    body: raw !== undefined ? raw : JSON.stringify(body === undefined ? {} : body),
  });
}
/** The one answer: 200, no-store, { v: 22 characters } and nothing else. → the token. */
async function oneAnswer(res) {
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('content-type')).toMatch(/^application\/json/);
  const j = await res.json();
  expect(Object.keys(j)).toEqual(['v']);
  expect(j.v).toMatch(/^[0-9A-Za-z]{22}$/);
  return j.v;
}
const count = (text, part) => text.split(part).length - 1;

// ───────────────────────────────────────────────────────────────────────────
describe('lib/pageBeacon — where the script goes', () => {
  const at = (html) => B.insertionPoint(html);

  test('after the doctype, <html> and <head> — as far as the document\'s opening goes, white space and comments between', () => {
    expect(at('<!doctype html><html lang="en"><head><title>x</title>')).toBe('<!doctype html><html lang="en"><head>'.length);
    expect(at('<!DOCTYPE html>\n<HTML>\n<HEAD data-a=b c=\'>\' d>\n<meta>')).toBe('<!DOCTYPE html>\n<HTML>\n<HEAD data-a=b c=\'>\' d>'.length);
    expect(at('<!-- a > b --> <!doctype html><!-- c --><html><body>')).toBe('<!-- a > b --> <!doctype html><!-- c --><html>'.length);
    expect(at('<!doctype html><body><p>x')).toBe('<!doctype html>'.length);
    expect(at('<html><body>')).toBe(6);
    expect(at('<head><title>')).toBe(6);
    expect(at('\uFEFF<!doctype html><p>')).toBe(16);
    // no opening at all: the very start (after a byte-order mark) — never past the white space or comment of a document that has begun
    expect(at('<h1>x</h1>')).toBe(0);
    expect(at('  <!-- note --><h1>x</h1>')).toBe(0);
    expect(at('\uFEFFtext')).toBe(1);
    expect(at('text only')).toBe(0);
    // a name that only begins like one of the two is the body
    expect(at('<header>x')).toBe(0);
    expect(at('<!doctype html><html5>')).toBe(15);
    expect(at('<!doctype html><html><headline>')).toBe(21);
    // each once, in order: a second <html>, a doctype after <html>, anything after <head>
    expect(at('<html><html><head>')).toBe(6);
    expect(at('<html><!doctype html><head>')).toBe(6);
    expect(at('<head><head>')).toBe(6);
    expect(at('<head><html>')).toBe(6);
  });

  test.each([
    ['a comment that never ends', '<!doctype html><!-- never <html><head>'],
    ['a comment a browser ends early (-->)', '<!--><html><head>-->'],
    ['a comment a browser ends early (--->)', '<!---><html><head>-->'],
    ['a comment a browser ends at --!>', '<!-- a --!><script>var s = "-->";</script><head>'],
    ['a doctype that never ends', '<!doctype html'],
    ['an <html> tag that never ends', '<!doctype html><html lang="en'],
    ['a quoted value that never ends', '<html lang="en><head><title>x</title>'],
    ['a <head> cut off at its name', '<!doctype html><html><head'],
    ['a self-closing slash', '<html/><head>'],
    ['a quote inside an attribute name', '<html a"b="c"><head>'],
    ['an attribute that begins with =', '<html ="x>y"><head>'],
    ['a quote inside a bare value', '<html a=b"c><head>'],
    ['two attributes with no space between', '<html a="b"c="d"><head>'],
    ['a < inside the tag', '<html <head>'],
    ['an attribute with = and no value', '<head a=>'],
  ])('%s is not guessed at: the document is served as stored', (_name, html) => {
    expect(at(html)).toBe(-1);
    expect(B.inject(html, 'funnel')).toBe(html);
  });

  test('inject: the tag once, at that place, every other byte as stored; nothing for a slug that is not one, or for what is not text', () => {
    const tag = B.tagFor('funnel');
    for (const html of [FUNNEL_HTML, PAGES.plain.html, '<!doctype html><body><script>var s = "</body></html><head>";</script>', ' ', '<html><head></head></html>trailing']) {
      const out = B.inject(html, 'funnel');
      const i = B.insertionPoint(html);
      expect(out).toBe(html.slice(0, i) + tag + html.slice(i));
      expect(out.replace(tag, '')).toBe(html);
      expect(count(out, B.MARKER + '=')).toBe(1);
      // served twice through it (or a page saved from its own served source): still one
      expect(B.inject(out, 'funnel')).toBe(out);
    }
    for (const slug of ['', 'Funnel', 'a b', 'a"><script>', 'x'.repeat(101), null, undefined, 7, ['funnel'], {}]) expect(B.inject(FUNNEL_HTML, slug)).toBe(FUNNEL_HTML);
    for (const html of ['', null, undefined, 7, Buffer.from('<h1>'), ['<h1>']]) expect(B.inject(html, 'funnel')).toBe(html);
    expect(tag).toBe(`<script data-yc-visit="funnel">${B.CODE}</script>`);
  });

  test('a page pasted from ANOTHER page\'s served source keeps that copy in its body and gets its own tag first — the first to run is the only one that reports (jsdom, below)', () => {
    const pasted = B.inject(PAGES.plain.html, 'other-page');
    const out = B.inject(pasted, 'funnel');
    expect(out.startsWith(B.tagFor('funnel') + B.tagFor('other-page'))).toBe(true);
  });

  test('the script can sit in any page: no closing script tag, no comment opening, no address of another origin, no storage, no cookie', () => {
    expect(B.CODE).not.toMatch(/<\/script|<!--/i);
    expect(B.CODE).not.toMatch(/https?:\/\//);
    expect(B.CODE).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB|navigator\.sendBeacon|XMLHttpRequest|eval\(|innerHTML/);
    // it reads a FIXED list of names from the address — never `c`, never the whole query, never the page's address
    const read = [...B.CODE.matchAll(/qs\.(?:get|has)\('([^']+)'\)/g)].map((m) => m[1]).sort();
    expect(read).toEqual(['ad', 'ad', 'ad', 'fbclid', 'gclid']);
    expect(B.CODE).toContain("var KEYS = ['src', 'utm_source', 'utm_medium', 'utm_campaign'];");
    expect(B.CODE).not.toMatch(/qs\.toString|qs\.entries|qs\.forEach|location\.href\b(?!\))|\.get\('c'\)|\.set\('c'/);
    expect(count(B.CODE, 'fetch(')).toBe(1);
    expect(B.CODE).toContain("fetch(location.origin + '/p/' + encodeURIComponent(slug) + '/visit'");
    expect(() => new Function(B.CODE)).not.toThrow();      // compile only
  });

  test('reading the opening is one pass: a megabyte of each hostile opening is answered in well under a second', () => {
    const big = 1 << 20;
    for (const html of [
      ' '.repeat(big) + '<head>', '<!---->'.repeat(big / 8) + '<head>', '<html ' + 'a=b '.repeat(big / 4) + '>', '<html ' + 'a="'.repeat(big / 4),
      '<html a=' + 'b'.repeat(big), '<!--' + '-'.repeat(big), '<html ' + 'a '.repeat(big / 2) + '<', '<html' + ' '.repeat(big),
    ]) {
      const t0 = process.hrtime.bigint();
      B.inject(html, 'funnel');
      expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(900);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('every way a page is served carries its script; nothing else does', () => {
  const TAG = B.tagFor('funnel');
  const servedAsStored = async (res, slug, html) => {
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-security-policy')).toBe(null);
    const text = await res.text();
    const tag = B.tagFor(slug);
    expect(count(text, tag)).toBe(1);
    expect(count(text, B.MARKER + '=')).toBe(1);
    expect(text.replace(tag, '')).toBe(html);                 // every stored byte, in order
    expect(text.indexOf(tag)).toBe(B.insertionPoint(html));
    return text;
  };

  test('/p/<slug> — on a public host and on the app host', async () => {
    await servedAsStored(await get('4lsg.com', '/p/funnel?utm_source=x'), 'funnel', FUNNEL_HTML);
    await servedAsStored(await get('4lsg.com', '/p/FUNNEL'), 'funnel', FUNNEL_HTML);      // the slug of the ROW, lower case
    // with no redirect to the public host, the app host serves the page itself
    process.env.LANDING_REDIRECT = '0';
    firmConfig._test({ resetCache: true });
    try { await servedAsStored(await get('app.4lsg.com', '/p/funnel'), 'funnel', FUNNEL_HTML); }
    finally { process.env.LANDING_REDIRECT = '1'; firmConfig._test({ resetCache: true }); }
  });

  test('a root slug', async () => {
    await servedAsStored(await get('4lsg.com', '/funnel'), 'funnel', FUNNEL_HTML);
    await servedAsStored(await get('4lsg.com', '/plain'), 'plain', PAGES.plain.html);
    await servedAsStored(await get('go.client.example', '/plain'), 'plain', PAGES.plain.html);
  });

  test('an address — the script names the PAGE, which the address does not; a host that is not its group\'s primary keeps its noindex unless the row is is_site', async () => {
    const primary = await get('4lsg.com', '/offer');
    await servedAsStored(primary, 'funnel', FUNNEL_HTML);
    expect(primary.headers.get('x-robots-tag')).toBe(null);
    const client = await get('go.client.example', '/');
    await servedAsStored(client, 'funnel', FUNNEL_HTML);
    expect(client.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const site = await get('go.client.example', '/site');
    await servedAsStored(site, 'funnel', FUNNEL_HTML);
    expect(site.headers.get('x-robots-tag')).toBe(null);
  });

  test('HEAD carries the same headers and no body', async () => {
    const full = await get('4lsg.com', '/p/funnel');
    const head = await get('4lsg.com', '/p/funnel', 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(await full.text())));
    expect(await head.text()).toBe('');
  });

  test('a page whose opening is not read is served byte for byte, without the script', async () => {
    const res = await get('4lsg.com', '/p/broken');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PAGES.broken.html);
  });

  test('a draft is never served, at /p/, at its root slug or at an address — so there is no script to skip', async () => {
    for (const p of ['/p/draftpage', '/draftpage', '/draft-addr']) {
      const res = await get('4lsg.com', p);
      expect([p, res.status, res.headers.get('location')]).toEqual([p, 302, FIRM]);
      expect(await res.text()).not.toContain(B.MARKER);
    }
  });

  test('the source: servePage is the one sender of a page\'s HTML, and it sends it through inject', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
    expect(count(src, 'page.html')).toBe(1);
    expect(src).toContain('.send(pageBeacon.inject(page.html, page.slug));');
    expect(count(src, 'servePage(res, page)')).toBe(4);       // its definition, /p/:slug, an address, a root slug
    expect(TAG.length).toBeLessThan(4096);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('POST /p/:slug/visit', () => {
  test('a visit to a live page is stored as kind page with the page\'s id and the host it was served on; the answer is its token', async () => {
    const v = await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {
      src: 'FB-Ad', utm_source: ' Facebook ', utm_medium: 'cpc', utm_campaign: 'New Year', ref: 'l.facebook.com', ad: 'facebook',
      c: TOKEN, gclid: CLICK, url: 'https://4lsg.com/offer?c=' + TOKEN, kind: 'booking', target_id: 999, host: 'evil.example',
    }));
    expect(world.visits).toHaveLength(1);
    expect(world.visits[0]).toEqual({
      token: v, kind: 'page', target_id: 11, host: '4lsg.com',
      src: 'fb-ad', utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'new year', ref_host: 'l.facebook.com', ad: 'facebook',
      visitor_day_hash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    // nothing else of the body, the address or the user agent reached a statement
    const bound = JSON.stringify(world.sent.map(([, p]) => p.map((x) => (Buffer.isBuffer(x) ? '<key>' : x))));
    for (const never of [TOKEN, CLICK, 'evil.example', 'https://', 'L3d-Test', '10.41.', '999']) expect(bound).not.toContain(never);
    expect(PV.KINDS).toContain('page');
  });

  test('the host stored is the one that served the page: a client\'s own domain, the app host, an upper-case slug', async () => {
    await oneAnswer(await report('go.client.example', '/p/funnel/visit', {}));
    await oneAnswer(await report('app.4lsg.com', '/p/plain/visit', {}));
    await oneAnswer(await report('4lsg.com', '/p/FUNNEL/visit', {}));
    await oneAnswer(await report('4lsg.com', '/p/textid/visit', {}));           // an id handed over as text is still the row's id
    expect(world.visits.map((r) => [r.kind, r.target_id, r.host])).toEqual([
      ['page', 11, 'go.client.example'], ['page', 12, 'app.4lsg.com'], ['page', 11, '4lsg.com'], ['page', 15, '4lsg.com'],
    ]);
    expect(world.visits[0]).toMatchObject({ src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null });
  });

  test.each([
    ['an unknown slug', '/p/no-such-page/visit', 1],
    ['a draft', '/p/draftpage/visit', 1],
    ['a slug that is not one', '/p/a%20b/visit', 0],
    ['a slug too long', '/p/' + 'x'.repeat(101) + '/visit', 0],
    ['a page with no id', '/p/noid/visit', 1],
  ])('%s: the same answer, nothing stored', async (_n, p, reads) => {
    await oneAnswer(await report('4lsg.com', p, { src: 'a' }));
    expect(world.visits).toEqual([]);
    expect(world.sent.filter(([f]) => /page_visit/.test(f))).toEqual([]);
    expect(world.sent).toHaveLength(reads);                  // the page's row at most; what is not a slug is never looked up
    expect(alert).not.toHaveBeenCalled();
  });

  test('a body value is text before it is anything else: a list, an object, a number or a long value is dropped and the visit still counts', async () => {
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', { src: ['a'], utm_source: { a: 1 }, utm_medium: 7, utm_campaign: 'x'.repeat(301), ref: [0], ad: ['google'] }));
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', undefined, { raw: '[1,2]' }));
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', undefined, { raw: 'src=a', headers: { 'content-type': 'text/plain' } }));
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', undefined, { raw: 'src[]=a&src[]=b&ad[x]=google', headers: { 'content-type': 'application/x-www-form-urlencoded' } }));
    expect(world.visits).toHaveLength(4);
    for (const r of world.visits) expect(r).toMatchObject({ kind: 'page', target_id: 11, src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null });
    for (const [, params] of world.sent) for (const p of params) expect(Array.isArray(p) || (p !== null && typeof p === 'object' && !Buffer.isBuffer(p))).toBe(false);
  });

  test('a body that announces more than a report is: the same answer, nothing read, nothing stored', async () => {
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', { src: 'a', pad: 'x'.repeat(3000) }));
    expect(world.sent).toEqual([]);
  });

  test('thirty a minute for one client, in the route\'s own bucket: the thirty-first gets the same answer and reads nothing', async () => {
    const one = { 'x-forwarded-for': '10.77.0.1' };
    for (let i = 0; i < 30; i++) await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {}, { headers: one }));
    expect(world.visits).toHaveLength(30);
    const before = world.sent.length;
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {}, { headers: one }));
    expect(world.visits).toHaveLength(30);
    expect(world.sent.length).toBe(before);
    // another client is not limited
    await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {}, { headers: { 'x-forwarded-for': '10.77.0.2' } }));
    expect(world.visits).toHaveLength(31);
  });

  test('a write that fails: the same answer, and ONE warning a day under the booking route\'s key — never the page\'s text or the visitor', async () => {
    world = makeWorld({ fail: { insert: true } });
    const v = await oneAnswer(await report('4lsg.com', '/p/funnel/visit', { src: 'secret-campaign' }));
    expect(world.visits).toEqual([]);
    expect(alert).toHaveBeenCalledTimes(1);
    const a = alert.mock.calls[0][1];
    expect(a).toMatchObject({ source: 'app', kind: 'page_visit_write_failed', severity: 'warning', group_key: 'page_visit_write_failed', title: 'Landing page visits are not being counted' });
    expect(a.dedup_key).toBe('page_visit_write_failed:' + new Date().toISOString().slice(0, 10));
    expect(a.message).toContain('"funnel"');
    expect(a.message).toContain('ER_NO_SUCH_TABLE');
    expect(a.message).not.toMatch(/secret-campaign|10\.41\.|L3d-Test/);
    expect(a.message).not.toContain(v);
  });

  test('a page read that fails and an alert that throws: still the one answer', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      world = makeWorld({ fail: { page: true } });
      await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {}));
      world = makeWorld({ fail: { insert: true } });
      alert.mockImplementationOnce(() => { throw new Error('alerts threw'); });
      await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {}));
      alert.mockImplementationOnce(() => Promise.reject(new Error('alerts rejected')));
      await oneAnswer(await report('4lsg.com', '/p/funnel/visit', {}));
    } finally { quiet.mockRestore(); }
  });

  test('the path answers a POST and nothing else, and the form submit never sees it', async () => {
    // a read of it on a public host is a dead end (the allowlist's own line), not the /p/ prefix's "allowed"
    for (const method of ['GET', 'HEAD']) {
      const res = await get('4lsg.com', '/p/funnel/visit', method);
      expect([method, res.status, res.headers.get('location')]).toEqual([method, 302, FIRM]);
    }
    expect(pageLanding._landingAllowed({ path: '/p/funnel/visit', method: 'POST' })).toBe(true);
    expect(pageLanding._landingAllowed({ path: '/p/funnel/visit', method: 'GET' })).toBe(false);
    expect(pageLanding._landingAllowed({ path: '/p/funnel/visit', method: 'PUT' })).toBe(false);
    // one segment more or less is not this route
    const deeper = await report('4lsg.com', '/p/funnel/visit/x', {});
    expect([deeper.status, await deeper.text()]).toEqual([404, 'NO ROUTE']);
    const submit = await report('4lsg.com', '/p/funnel', {});
    expect(submit.status).toBe(303);                                  // POST /p/:slug — the form submit, as before
    expect(world.visits).toEqual([]);
    // a page whose slug is "visit" is still a page: its form submit, and its own report
    PAGES.visit = page(16, 'visit', '<h1>V</h1>');
    try {
      expect((await report('4lsg.com', '/p/visit', {})).status).toBe(303);
      await oneAnswer(await report('4lsg.com', '/p/visit/visit', {}));
      expect(world.visits.map((r) => r.target_id)).toEqual([16]);
    } finally { delete PAGES.visit; }
  });

  test('a PORTAL host serves the portal and nothing else: 404, no statement, nothing stored — whatever else the request says', async () => {
    for (const headers of [{}, { 'x-forwarded-host': 'portal.vmc.example' }]) {
      const res = await report('portal.vmc.example', '/p/funnel/visit', { src: 'a' }, { headers });
      expect([res.status, await res.text(), res.headers.get('cache-control')]).toEqual([404, 'Not Found', 'no-store']);
    }
    // named as a portal host AND a public one: neither surface
    const both = await fetch(base + '/p/funnel/visit', { method: 'POST', headers: { 'content-type': 'application/json', 'x-original-host': '4lsg.com', 'x-forwarded-host': 'portal.vmc.example' }, body: '{}' });
    expect(both.status).toBe(404);
    expect(world.sent).toEqual([]);
    expect(world.visits).toEqual([]);
  });

  test('the route reads no key and no sign-in: the source names no auth, and the limiter is called with the client address every limiter uses', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
    const a = src.indexOf("router.post('/p/:slug/visit'");
    const route = src.slice(a, src.indexOf("router.post('/p/:slug',", a));
    expect(a).toBeGreaterThan(0);
    expect(route).not.toMatch(/jwtOrApiKey|x-readonly-api-key|authorization|req\.auth|req\.query|req\.originalUrl|referer/i);
    expect(route).toContain('if (visitLimited(getClientIp(req))) return visitAnswer(res);');
    expect(route.indexOf('visitLimited(')).toBeLessThan(route.indexOf('getPageBySlug('));
    expect(route.indexOf('VISIT_BODY_MAX')).toBeLessThan(route.indexOf('getPageBySlug('));
    expect(src).toContain('const visitLimited = makeLimiter(60 * 1000, 30);');
    expect(count(route, 'return visitAnswer(res')).toBe(7);                // every way out of the route
    expect(route).not.toMatch(/res\.(?:status|json|send|redirect)\(/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('the script, run on the page as served', () => {
  const OPEN = [];
  afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
  const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

  /** Fetch the page from the app as `host` serves it at `servedPath`, and open it in jsdom at `url`. */
  async function open(host, servedPath, url, { referrer, html, fetchImpl } = {}) {
    const text = html !== undefined ? html : await (await get(host, servedPath)).text();
    const posts = [];
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(String(e && e.message)));
    const dom = new JSDOM(text, {
      url, referrer, runScripts: 'dangerously', virtualConsole: vc, pretendToBeVisual: true,
      beforeParse(window) {
        window.fetch = fetchImpl || ((u, init) => { posts.push({ url: String(u), init }); return Promise.resolve({ ok: true, json: async () => ({ v: 'x' }) }); });
      },
    });
    OPEN.push(dom.window);
    await settle();
    const doc = dom.window.document;
    const href = (id) => doc.getElementById(id).getAttribute(id === 'frame' ? 'src' : 'href');
    return { dom, doc, posts, errors, href, window: dom.window };
  }

  const TAGGED = `?c=${TOKEN}&src=FB-Ad&utm_source=Facebook&utm_medium=cpc&utm_campaign=New%20Year&utm_term=lawyer&fbclid=${CLICK}&other=PRIVATE#top`;
  const CARRIED = 'src=FB-Ad&utm_source=Facebook&utm_medium=cpc&utm_campaign=New+Year&ad=facebook';

  test('ONE report, to the origin that served the page, naming the page: the fixed values and nothing else — never `c`, the click id, the address or its query', async () => {
    const p = await open('go.client.example', '/', 'https://go.client.example/' + TAGGED, { referrer: 'https://l.facebook.com/l.php?u=SEARCHED' });
    expect(p.errors).toEqual([]);
    expect(p.posts).toHaveLength(1);
    expect(p.posts[0].url).toBe('https://go.client.example/p/funnel/visit');
    expect(p.posts[0].init).toMatchObject({ method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(p.posts[0].init.body)).toEqual({ src: 'FB-Ad', utm_source: 'Facebook', utm_medium: 'cpc', utm_campaign: 'New Year', ad: 'facebook', ref: 'l.facebook.com' });
    for (const never of [TOKEN, CLICK, 'PRIVATE', 'SEARCHED', 'lawyer', 'go.client.example', 'https://', '?', 'fbclid']) expect(p.posts[0].init.body).not.toContain(never);
    // …and what the page sent is what the route stores, on that host
    await oneAnswer(await report('go.client.example', '/p/funnel/visit', undefined, { raw: p.posts[0].init.body }));
    expect(world.visits[0]).toMatchObject({ kind: 'page', target_id: 11, host: 'go.client.example', src: 'fb-ad', utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'new year', ref_host: 'l.facebook.com', ad: 'facebook' });
  });

  test('the page\'s source goes onto its same-origin booking links and frames, root-relative; a value a link has is kept, `c` is never touched, nothing else moves', async () => {
    const p = await open('4lsg.com', '/offer', 'https://4lsg.com/offer' + TAGGED);
    expect(p.errors).toEqual([]);
    expect(p.href('book')).toBe('/book/consult?' + CARRIED);
    expect(p.href('short')).toBe('/b/consult?' + CARRIED + '#times');
    expect(p.href('own')).toBe(`/b/consult?src=own-tag&c=${TOKEN}&utm_medium=email&utm_source=Facebook&utm_campaign=New+Year&ad=facebook`);
    expect(p.href('clicked')).toBe('/book/consult?gclid=KEEP&src=FB-Ad&utm_source=Facebook&utm_medium=cpc&utm_campaign=New+Year');   // an ad click already: no flag added
    expect(p.href('frame')).toBe('/book/consult?embed=1&' + CARRIED);
    expect(p.href('addr')).toBe('/booknow?' + CARRIED);                 // marked by the author: data-yc-carry
    // untouched, to the byte
    expect(p.href('about')).toBe('/about');
    expect(p.href('deep')).toBe('/book/consult/extra');
    expect(p.href('away')).toBe('https://other.example/book/consult');
    expect(p.href('addr-away')).toBe('https://other.example/booknow');
    expect(p.href('mail')).toBe('mailto:office@firm.example');
    expect(p.doc.getElementById('none').hasAttribute('href')).toBe(false);
    // no link anywhere gained the contact token, the click id or another key of the address
    const all = [...p.doc.querySelectorAll('a[href],iframe[src]')].map((el) => el.getAttribute('href') || el.getAttribute('src')).join('\n');
    expect(count(all, TOKEN)).toBe(1);                                 // the one the author wrote
    for (const never of [CLICK, 'PRIVATE', 'lawyer', 'fbclid', 'other=', 'utm_term']) expect(all).not.toContain(never);
    // the body the author wrote is otherwise as written ("</body>" inside a script's string included)
    expect(p.doc.querySelector('h1').textContent).toBe('FUNNEL');
    expect(p.window.closing).toBe('</body></html>');
    expect(p.doc.head.firstElementChild.getAttribute('data-yc-visit')).toBe('funnel');
    expect(p.doc.documentElement.getAttribute('lang')).toBe('en');
    expect(p.doc.compatMode).toBe('CSS1Compat');                       // the doctype still leads: not quirks mode
  });

  test('the booking page reads what was carried: its own report says the tag, the utm values and the ad flag (public/book.html visitValues)', async () => {
    const p = await open('4lsg.com', '/offer', 'https://4lsg.com/offer' + TAGGED);
    const carried = new URL(p.href('book'), 'https://4lsg.com/offer');
    const raw = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');
    const a = raw.indexOf('function visitValues()');
    const fnSrc = raw.slice(a, raw.indexOf('function reportVisit()', a));
    const values = (search, referrer) => new Function('qs', 'srcTag', 'document', 'VISIT_VALUE_MAX', fnSrc + '\nreturn visitValues();')(
      new URLSearchParams(search), new URLSearchParams(search).get('src') || '', { referrer }, 300);
    expect(values(carried.search, 'https://4lsg.com/offer')).toEqual({ src: 'FB-Ad', utm_source: 'Facebook', utm_medium: 'cpc', utm_campaign: 'New Year', ad: 'facebook', ref: '4lsg.com' });
    // the word is one of two, and an id on the booking page's own address still decides
    expect(values('?ad=google', '').ad).toBe('google');
    expect(values('?ad=bing', '').ad).toBe(undefined);
    expect(values('?ad=Google', '').ad).toBe(undefined);
    expect(values('?ad=facebook&gclid=1', '').ad).toBe('google');
    expect(values('?ad=google&ad=facebook', '').ad).toBe('google');
  });

  test('a link added after the page was built is rewritten too; one added by the parser later in the document needs no second pass', async () => {
    const p = await open('4lsg.com', '/offer', 'https://4lsg.com/offer?src=late&gclid=' + CLICK);
    const a = p.doc.createElement('a');
    a.id = 'later';
    a.setAttribute('href', '/book/consult');
    const wrap = p.doc.createElement('div');
    wrap.appendChild(a);
    p.doc.body.appendChild(wrap);
    await settle();
    expect(a.getAttribute('href')).toBe('/book/consult?src=late&ad=google');
    expect(p.href('book')).toBe('/book/consult?src=late&ad=google');
    expect(p.posts).toHaveLength(1);
    expect(JSON.parse(p.posts[0].init.body)).toEqual({ src: 'late', ad: 'google' });
  });

  test('a browser with no MutationObserver: the links are carried once the document is complete', async () => {
    const html = await (await get('4lsg.com', '/offer')).text();
    const dom = new JSDOM(html, { url: 'https://4lsg.com/offer?src=a', runScripts: 'dangerously', virtualConsole: new VirtualConsole(), beforeParse(w) { w.fetch = () => Promise.resolve({}); delete w.MutationObserver; } });
    OPEN.push(dom.window);
    await settle();
    expect(dom.window.MutationObserver).toBe(undefined);
    expect(dom.window.document.getElementById('book').getAttribute('href')).toBe('/book/consult?src=a');
    expect(dom.window.document.getElementById('frame').getAttribute('src')).toBe('/book/consult?embed=1&src=a');
  });

  test('an address with nothing to carry: the visit is reported, empty, and no link is touched', async () => {
    const p = await open('4lsg.com', '/p/funnel', `https://4lsg.com/p/funnel?c=${TOKEN}&other=x&ad=bing`);
    expect(p.posts).toHaveLength(1);
    expect(p.posts[0].url).toBe('https://4lsg.com/p/funnel/visit');
    expect(p.posts[0].init.body).toBe('{}');
    for (const [id, want] of [['book', '/book/consult'], ['short', '/b/consult#times'], ['frame', '/book/consult?embed=1'], ['addr', '/booknow']]) expect(p.href(id)).toBe(want);
  });

  test('values the address should not have: a long one, an empty one and a repeated one', async () => {
    const p = await open('4lsg.com', '/offer', `https://4lsg.com/offer?src=${'x'.repeat(301)}&utm_source=&utm_medium=a&utm_medium=b&ad=google`);
    expect(JSON.parse(p.posts[0].init.body)).toEqual({ utm_medium: 'a', ad: 'google' });
    expect(p.href('book')).toBe('/book/consult?utm_medium=a&ad=google');
  });

  test('a page that holds a second copy of the script (pasted from another page\'s served source) reports once, as itself', async () => {
    const other = B.tagFor('other-page');
    const html = B.inject(FUNNEL_HTML.replace('<h1>FUNNEL</h1>', '<h1>FUNNEL</h1>' + other), 'funnel');
    expect(count(html, B.MARKER + '=')).toBe(2);
    const p = await open(null, null, 'https://4lsg.com/offer?src=a', { html });
    expect(p.posts.map((x) => x.url)).toEqual(['https://4lsg.com/p/funnel/visit']);
    expect(p.href('book')).toBe('/book/consult?src=a');
  });

  test('a page with a <base> on another origin: the report still goes to the origin that served the page, and a link that now leaves it is not touched', async () => {
    const html = B.inject('<!doctype html><html><head><base href="https://cdn.other.example/assets/"></head><body><a id="book" href="/book/consult">b</a><a id="here" href="https://4lsg.com/book/consult">h</a></body></html>', 'funnel');
    const p = await open(null, null, 'https://4lsg.com/offer?src=a', { html });
    expect(p.posts.map((x) => x.url)).toEqual(['https://4lsg.com/p/funnel/visit']);
    expect(p.href('book')).toBe('/book/consult');
    expect(p.doc.getElementById('here').getAttribute('href')).toBe('https://4lsg.com/book/consult?src=a');
  });

  test('a report that cannot be sent changes nothing on the page: fetch missing, throwing or rejecting — the links are still carried', async () => {
    for (const fetchImpl of [undefined, () => { throw new Error('blocked'); }, () => Promise.reject(new Error('offline'))]) {
      const html = await (await get('4lsg.com', '/offer')).text();
      const errors = [];
      const vc = new VirtualConsole();
      vc.on('jsdomError', (e) => errors.push(String(e && e.message)));
      const dom = new JSDOM(html, { url: 'https://4lsg.com/offer?src=a', runScripts: 'dangerously', virtualConsole: vc, beforeParse(w) { if (fetchImpl) w.fetch = fetchImpl; else delete w.fetch; } });
      OPEN.push(dom.window);
      await settle();
      expect(errors).toEqual([]);
      expect(dom.window.document.getElementById('book').getAttribute('href')).toBe('/book/consult?src=a');
      expect(dom.window.closing).toBe('</body></html>');
    }
  });

  test('a page with no doctype and no head: the script runs from the top, and the page stays in the mode it was written for', async () => {
    const p = await open('4lsg.com', '/plain', 'https://4lsg.com/plain?utm_source=x');
    expect(p.errors).toEqual([]);
    expect(p.posts.map((x) => [x.url, x.init.body])).toEqual([['https://4lsg.com/p/plain/visit', '{"utm_source":"x"}']]);
    expect(p.doc.compatMode).toBe('BackCompat');
    expect(p.doc.querySelector('h1').textContent).toBe('PLAIN');
  });
});
