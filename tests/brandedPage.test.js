// tests/brandedPage.test.js
//
/**
 * /docReq on a BRAND's address is the brand's page before any script runs
 * (lib/brandedPage.js, sent by lib/shellFraming.js publicPage): the title, the
 * tab icons and the logo a link preview reads, and that the page shows while
 * its list loads or when it ends on an error. Every other host, every other
 * page, and a brand that cannot be read: the file, byte for byte.
 *
 * Real: lib/brandedPage, lib/shellFraming (the route production mounts),
 * lib/pageBrand, express, public/docReq.html and its own script in jsdom.
 * Scripted: whose host the request is for (lib/hostBrand), the brand row
 * (brandService.getCached). No database.
 *
 * Run:  npx jest tests/brandedPage.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { JSDOM, VirtualConsole } = require('jsdom');

const HOST = { brand: null };            // the brand id of the request's host, null = not a brand's
const BRANDS = { row: null, fail: false, calls: 0 };
jest.mock('../lib/hostBrand', () => ({ hostBrand: () => (HOST.brand == null ? null : { brand_id: HOST.brand }) }));
jest.mock('../services/brandService', () => ({
  getCached: async (_db, id) => { BRANDS.calls++; if (BRANDS.fail) throw new Error('down'); return BRANDS.row && BRANDS.row.id === id ? BRANDS.row : null; },
}));
jest.mock('../lib/tenantDb', () => ({ getDb: () => ({ query: async () => { throw new Error('no query expected'); } }) }));

const brandedPage = require('../lib/brandedPage');
const { publicStatic, publicPage } = require('../lib/shellFraming');

const FILE = path.join(__dirname, '..', 'public', 'docReq.html');
const DOCREQ = fs.readFileSync(FILE, 'utf8');
const VMC = { id: 1, name: 'Virtual <Mediation> & Center', logo_url: 'https://brand.test/logo.svg?a=1&b="2"', site_url: 'https://brand.test/', favicon_url: 'https://brand.test/icon.png', accent_color: '#8C52FF', phone: '2487832000', email: 'office@brand.test' };

let server; let port;
beforeAll(async () => {
  const app = express();
  app.use(publicStatic());
  app.get('/:page', publicPage);
  app.use((_req, res) => res.status(404).send('no'));
  await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
  port = server.address().port;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
let warn;
beforeEach(() => { HOST.brand = null; BRANDS.row = null; BRANDS.fail = false; BRANDS.calls = 0; warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

function get(rawPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['cache-control'] || null, type: res.headers['content-type'] || null, csp: res.headers['content-security-policy'] || null, etag: res.headers.etag || null, length: res.headers['content-length'] || null, body }));
    });
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });
/** Boot a served page with its own script; `answer` = the list's JSON or a failing status. */
async function boot(html, answer) {
  const dom = new JSDOM(html, { url: 'https://virtualmediationcenter.test/docReq?case=BRANDCAS', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  DOMS.push(dom);
  const { window } = dom;
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.fetch = async () => (typeof answer === 'number' ? { ok: false, status: answer, json: async () => ({}) } : { ok: true, status: 200, json: async () => answer });
  const inline = [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline).toHaveLength(1);
  window.eval(inline[0]);
  await new Promise((r) => window.setTimeout(r, 20));
  return { doc: window.document, errors };
}
const icons = (doc) => [...doc.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map((l) => l.getAttribute('href'));
const staticDoc = (html) => { const d = new JSDOM(html); DOMS.push(d); return d.window.document; };
// What a reader that runs no script sees of whose page it is.
const staticFace = (html) => { const d = staticDoc(html); return { title: d.title, icons: icons(d), head: d.getElementById('brand-head').innerHTML.trim() }; };

describe('the file this was written for', () => {
  const ID = { name: 'X', logo_url: '', site_url: '', favicon_url: '', accent_color: '' };
  const part = (k) => DOCREQ.match(brandedPage.DOCREQ[k]);

  test('each part is in public/docReq.html exactly once, and is the whole of what names the firm up there', () => {
    for (const k of Object.keys(brandedPage.DOCREQ)) expect([k, (part(k) || []).length]).toEqual([k, 1]);
    expect(part('title')[0]).toMatch(/^ *<title>Documents Needed \| [^<]+<\/title>\n$/);
    expect(part('icons')[0].trim().split('\n')).toHaveLength(3);                  // the run of icon lines, all of it
    expect((DOCREQ.match(/<link rel="(?:icon|apple-touch-icon)"/g) || []).length).toBe(3);
    expect(part('head')[0]).toMatch(/^ *<div id="brand-head">\n[\s\S]*<img class="logo"[^>]*>\n[\s\S]*<\/div>\n$/);
    expect(part('head')[0].split('<div').length).toBe(2);                        // that block and no further
    // with the four taken out, nothing before the loading line carries a picture, a link out or a title
    const rest = Object.keys(brandedPage.DOCREQ).reduce((src, k) => src.replace(brandedPage.DOCREQ[k], ''), DOCREQ);
    expect(rest.slice(rest.indexOf('<body>'), rest.indexOf('<div id="loading">'))).not.toMatch(/<img|<a |<title/);
  });

  test('a file missing a part, or with one twice, is not rewritten at all', () => {
    for (const k of Object.keys(brandedPage.DOCREQ)) {
      const found = part(k)[0];
      expect([k, brandedPage.docReqFor(DOCREQ.replace(found, ''), ID)]).toEqual([k, null]);
      expect([k, brandedPage.docReqFor(DOCREQ.replace(found, found + '\n' + found), ID)]).toEqual([k, null]);
    }
    expect(brandedPage.docReqFor(DOCREQ, ID)).not.toBeNull();
  });

  test('this file names no firm of its own: the parts are found by shape', () => {
    const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'brandedPage.js'), 'utf8');
    expect(lib).not.toMatch(/Legal Solutions|legalsolutions|4lsg|iili\.io/i);
  });
});

describe('GET /docReq', () => {
  test('not a brand\'s host: the file, byte for byte, and no brand is read', async () => {
    const r = await get('/docReq?case=ABC');
    expect([r.status, r.body === DOCREQ, r.cache, r.csp]).toEqual([200, true, 'private, no-cache, must-revalidate', null]);
    expect(r.type).toMatch(/^text\/html/);
    expect(BRANDS.calls).toBe(0);
  });

  test('only a brand\'s host asking for /docReq reaches the rewriter; everything else is sent as before it existed', async () => {
    const spy = jest.spyOn(brandedPage, 'render');
    try {
      await get('/docReq?case=ABC');
      HOST.brand = 1; BRANDS.row = VMC;
      await get('/book');
      expect(spy).not.toHaveBeenCalled();
      await get('/docReq?case=ABC');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  test('render never throws: a database that cannot be had is the file', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    await expect(brandedPage.render({}, FILE, { getDb: () => { throw new Error('no tenant database'); } })).resolves.toBeNull();
    await expect(brandedPage.render({}, path.join(__dirname, '..', 'public', 'book.html'))).resolves.toBeNull();
    await expect(brandedPage.render({}, FILE)).resolves.toContain('<title>Documents Needed | Virtual &lt;Mediation&gt; &amp; Center</title>');
  });

  test('a brand\'s host: the brand\'s title, icon, logo and colour — nothing of the firm\'s before a script runs', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    const r = await get('/docReq?case=ABC');
    expect([r.status, r.cache, r.csp]).toEqual([200, 'private, no-cache, must-revalidate', null]);
    expect(r.type).toMatch(/^text\/html/);
    const d = staticDoc(r.body);
    expect(d.title).toBe('Documents Needed | Virtual <Mediation> & Center');
    expect(icons(d)).toEqual(['https://brand.test/icon.png']);
    const head = d.getElementById('brand-head');
    const a = head.querySelector('a'), img = head.querySelector('img');
    expect([a.getAttribute('href'), a.target, a.rel]).toEqual(['https://brand.test/', '_blank', 'noopener']);
    expect([img.className, img.getAttribute('src'), img.alt]).toEqual(['logo brand-logo', 'https://brand.test/logo.svg?a=1&b="2"', 'Virtual <Mediation> & Center']);
    expect(head.children).toHaveLength(1);
    expect(r.body).toContain('<style>:root { --accent: #8c52ff; }</style>\n</head>');
    expect(r.body).not.toContain('<Mediation>');                       // the name went in as text
    const top = r.body.slice(0, r.body.indexOf('<div id="loading">'));
    expect(top).not.toMatch(/Legal Solutions Group|legalsolutions\.group|iili\.io/);
    // the rest of the page is the file's
    expect(r.body.slice(r.body.indexOf('<div id="loading">'))).toBe(DOCREQ.slice(DOCREQ.indexOf('<div id="loading">')));
  });

  test('what the brand lacks is left out, never the firm\'s: name as text, no link, no icon, no colour', async () => {
    HOST.brand = 1; BRANDS.row = { id: 1, name: 'Plain Brand', logo_url: 'javascript:alert(1)', site_url: '', favicon_url: null, accent_color: 'red' };
    const r = await get('/docReq');
    expect(staticFace(r.body)).toEqual({ title: 'Documents Needed | Plain Brand', icons: [], head: '<div class="brand-name">Plain Brand</div>' });
    expect(r.body).not.toContain('--accent:');
    BRANDS.row = { id: 1, name: 'A <b>B</b> & "C"' };
    const named = await get('/docReq');
    expect(named.body).toContain('<div id="brand-head"><div class="brand-name">A &lt;b&gt;B&lt;/b&gt; &amp; &quot;C&quot;</div></div>');
    expect(staticDoc(named.body).getElementById('brand-head').textContent).toBe('A <b>B</b> & "C"');
    BRANDS.row = { id: 1, name: '' };
    expect(staticFace((await get('/docReq')).body)).toEqual({ title: 'Documents Needed', icons: [], head: '<div class="brand-name"></div>' });
  });

  test('a brand that cannot be read is the firm\'s page: the file', async () => {
    HOST.brand = 1; BRANDS.row = null;
    expect((await get('/docReq?case=ABC')).body === DOCREQ).toBe(true);
    BRANDS.row = VMC; BRANDS.fail = true;
    const r = await get('/docReq?case=ABC');
    expect([r.status, r.body === DOCREQ]).toEqual([200, true]);
    expect(BRANDS.calls).toBeGreaterThan(0);
  });

  test('another page on a brand\'s host is its file, and /docReq.html (the static sender) too', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    const book = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');
    expect((await get('/book')).body === book).toBe(true);
    expect((await get('/docReq.html')).body === DOCREQ).toBe(true);
    expect(BRANDS.calls).toBe(0);
    expect(brandedPage.applies({}, path.join(__dirname, '..', 'public', 'book.html'))).toBe(false);
    expect(brandedPage.applies({}, FILE)).toBe(true);
    HOST.brand = null;
    expect(brandedPage.applies({}, FILE)).toBe(false);
  });
});

describe('the served page, booted', () => {
  test('a list that cannot be loaded: the brand\'s logo, title and icon stay with the error', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    const { body } = await get('/docReq?case=BRANDCAS');
    for (const answer of [404, 429, 500]) {
      const { doc, errors } = await boot(body, answer);
      const head = doc.getElementById('brand-head');
      expect(head.classList.contains('ready')).toBe(true);
      expect(head.querySelector('img').getAttribute('src')).toBe(VMC.logo_url);
      expect(doc.title).toBe('Documents Needed | Virtual <Mediation> & Center');
      expect(icons(doc)).toEqual(['https://brand.test/icon.png']);
      expect(doc.getElementById('error-msg').style.display).toBe('block');
      expect(errors).toEqual([]);
    }
  });

  test('the list answers with the brand: the page ends as it does from the plain file', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    const { body } = await get('/docReq?case=BRANDCAS');
    const brand = { name: VMC.name, logo_url: VMC.logo_url, site_url: VMC.site_url, favicon_url: VMC.favicon_url, phone: VMC.phone, email: VMC.email, accent_color: '#8c52ff' };
    const answer = { name: 'Jane', items: ['W2'], brand };
    const served = await boot(body, answer), plain = await boot(DOCREQ, answer);
    const face = ({ doc }) => ({ title: doc.title, icons: icons(doc), head: doc.getElementById('brand-head').innerHTML, note: doc.getElementById('footer-note').innerHTML, main: doc.getElementById('main').style.display, accent: doc.documentElement.style.getPropertyValue('--accent') });
    expect(face(served)).toEqual(face(plain));
    expect(served.errors).toEqual([]);
  });
});

describe('the rewritten page as a response', () => {
  test('HEAD has no body and the GET\'s length; a repeat with its ETag is a 304', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    const full = await get('/docReq?case=ABC');
    expect(full.etag).toBeTruthy();
    const head = await get('/docReq?case=ABC', { method: 'HEAD' });
    expect([head.status, head.body, head.length]).toEqual([200, '', String(Buffer.byteLength(full.body))]);
    const again = await get('/docReq?case=ABC', { headers: { 'If-None-Match': full.etag } });
    expect([again.status, again.body]).toEqual([304, '']);
    BRANDS.row = { ...VMC, name: 'Renamed' };
    expect((await get('/docReq?case=ABC', { headers: { 'If-None-Match': full.etag } })).status).toBe(200);
  });
});

describe('a brand\'s host sent the firm\'s page says so', () => {
  test('each time, and never for a page served as intended', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    await get('/docReq'); await get('/book');
    HOST.brand = null;
    await get('/docReq');
    expect(warn).not.toHaveBeenCalled();
    HOST.brand = 1; BRANDS.row = null;
    await get('/docReq'); await get('/docReq');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[brandedPage\] the brand could not be read/);
    await brandedPage.render({}, FILE, { getDb: () => { const e = new Error('x'); e.code = 'TENANT_DB_UNAVAILABLE'; throw e; } });
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[2][1]).toBe('TENANT_DB_UNAVAILABLE');
  });

  test('a colour that is not #rrggbb never reaches the page, whoever calls', () => {
    const id = { name: 'X', logo_url: '', site_url: '', favicon_url: '', accent_color: 'red;}</style><script>alert(1)</script>' };
    const html = brandedPage.docReqFor(DOCREQ, id);
    expect(html).not.toContain('alert(1)');
    expect(html).not.toContain('--accent:');
    expect(brandedPage.docReqFor(DOCREQ, { ...id, accent_color: '#8c52ff' })).toContain('<style>:root { --accent: #8c52ff; }</style>');
  });
});

describe('/:page sends files of public/ only', () => {
  test.each([
    '/..%2Fviews%2Fv', '/..%2Fpublic%2FdocReq', '/%2E%2E%2Fviews%2Fv', '/..%5Cviews%5Cv', '/x%2F..%2F..%2Fviews%2Fv',
    '/forms%2Frender', '/js%2F..%2F..%2Fref%2Fpages%2Fform',
  ])('%s is not a page', async (p) => {
    const r = await get(p);
    expect([p, r.status, r.body]).toEqual([p, 404, 'no']);
  });

  test('a brand\'s host gets no other file through the rewriter either', async () => {
    HOST.brand = 1; BRANDS.row = VMC;
    const spy = jest.spyOn(brandedPage, 'render');
    try {
      const r = await get('/..%2Fpublic%2FdocReq');
      expect([r.status, r.body]).toEqual([404, 'no']);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('the pages it always sent are still sent', async () => {
    for (const p of ['/docReq', '/book', '/index', '/mcpConnect']) expect([p, (await get(p)).status]).toEqual([p, 200]);
    expect(fs.existsSync(path.join(__dirname, '..', 'views', 'v.html'))).toBe(true);   // the file the first case would have reached
  });
});
