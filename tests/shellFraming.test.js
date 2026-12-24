// tests/shellFraming.test.js
//
/**
 * lib/shellFraming.js — the shell and the AI-app consent pane may be framed
 * only by their own origin (MCP OAuth P1a-4).
 *
 * WHAT IS LOCKED
 *   - the two headers go out with the shell file by EVERY spelling of its
 *     path that reaches it (/, /index.html, /index, a query, percent-encoding,
 *     doubled slashes, a dot segment, an encoded climb through the `/:page`
 *     route), and with the consent pane;
 *   - the property itself: over every .html file of public/, a response whose
 *     body is the shell or the pane carries the headers, and no other does —
 *     the pages meant to be framed by other sites (book.html, the external
 *     form) above all;
 *   - server.js calls it from both places a file of public/ is sent, and has
 *     no third.
 *
 * The app below mounts the SAME two senders server.js mounts
 * (lib/shellFraming.js publicStatic / publicPage — server.js itself cannot
 * be loaded without a database); the last describe pins server.js to them
 * and to sending no file of its own.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { frameSelfOnly, isSelfOnly, FILES, publicStatic, publicPage } = require('../lib/shellFraming');

const PUBLIC = path.join(__dirname, '..', 'public');
const CSP = "frame-ancestors 'self'";
const SHELL = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const PANE = fs.readFileSync(path.join(PUBLIC, 'mcpConnect.html'), 'utf8');
const PAGE = fs.readFileSync(path.join(PUBLIC, 'mcpConnections.html'), 'utf8');   // the connections page (P1a-4b)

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

// A raw request: fetch() and the URL class tidy a path (dot segments, case of escapes) before it is sent.
function get(rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['cache-control'] || null, type: res.headers['content-type'] || null, csp: res.headers['content-security-policy'] || null, xfo: res.headers['x-frame-options'] || null, etag: res.headers.etag, body }));
    });
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

describe('the shell and the consent pane', () => {
  test.each([
    '/', '/index.html', '/index', '/?open=case-12', '/index.html?x=1', '/index%2Ehtml', '/%69ndex.html', '//index.html',
    '/./index.html',
  ])('the shell by %s carries both headers', async (p) => {
    const r = await get(p);
    expect([r.status, r.body === SHELL]).toEqual([200, true]);
    expect([r.csp, r.xfo]).toEqual([CSP, 'SAMEORIGIN']);
  });

  // An encoded slash inside the one segment of /:page is not a page at all since the route
  // keeps to public/ (tests/brandedPage.test.js) — so the shell is not sent by that spelling, with or without headers.
  test('the shell by /x%2F..%2Findex is no longer sent', async () => {
    const r = await get('/x%2F..%2Findex');
    expect([r.status, r.body === SHELL]).toEqual([404, false]);
  });

  test.each(['/mcpConnect.html', '/mcpConnect', '/mcpConnect.html?request=abc'])('the consent pane by %s carries both headers', async (p) => {
    const r = await get(p);
    expect([r.status, r.body === PANE]).toEqual([200, true]);
    expect([r.csp, r.xfo]).toEqual([CSP, 'SAMEORIGIN']);
  });

  test('what the two senders set before this slice is unchanged: HTML is revalidated, by either road; scripts and styles keep their types', async () => {
    for (const p of ['/', '/index.html', '/index', '/settings.html', '/settings', '/book.html']) {
      expect([p, (await get(p)).cache]).toEqual([p, 'private, no-cache, must-revalidate']);
    }
    expect((await get('/scripts.js')).type).toMatch(/^application\/javascript/);
    expect((await get('/style.css')).type).toMatch(/^text\/css/);
    expect((await get('/scripts.js')).cache).not.toBe('private, no-cache, must-revalidate');
  });

  test('a revalidation (304) carries them too', async () => {
    const first = await get('/index.html');
    const r = await get('/index.html', { 'if-none-match': first.etag });
    expect([r.status, r.csp, r.xfo]).toEqual([304, CSP, 'SAMEORIGIN']);
  });
});

describe('every page of public/', () => {
  const pages = [];
  (function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith('.html')) pages.push(`${rel}/${e.name}`);
    }
  })(PUBLIC, '');

  test('only a response that IS the shell or the pane carries the headers', async () => {
    expect(pages.length).toBeGreaterThan(60);
    const framed = [];
    for (const p of pages) {
      const urls = [encodeURI(p)];
      if (p.lastIndexOf('/') === 0) urls.push(encodeURI(p.slice(0, -5)));   // the `/:page` spelling of a top-level file
      for (const u of urls) {
        const r = await get(u);
        if (r.status === 301) continue;          // a folder of the same name: static redirects to it, with its own headers
        expect([u, r.status]).toEqual([u, 200]);
        const is = r.body === SHELL || r.body === PANE || r.body === PAGE;
        expect([u, r.csp, r.xfo]).toEqual(is ? [u, CSP, 'SAMEORIGIN'] : [u, null, null]);
        if (is) framed.push(u);
      }
    }
    expect(framed.sort()).toEqual(['/index', '/index.html', '/mcpConnect', '/mcpConnect.html', '/mcpConnections', '/mcpConnections.html']);
  });

  test('the pages other sites frame are left alone, and so is another index.html', async () => {
    for (const p of ['/book.html', '/book', '/forms/render.html', '/portal/index.html', '/portal/', '/settings.html', '/manage.html']) {
      const r = await get(p);
      expect([p, r.status, r.csp, r.xfo]).toEqual([p, 200, null, null]);
    }
    expect((await get('/no-such-page')).csp).toBeNull();
  });
});

describe('isSelfOnly', () => {
  test('the two files by absolute path, any case, any spelling; nothing else', () => {
    expect(FILES).toEqual(['index.html', 'mcpConnect.html', 'mcpConnections.html']);
    for (const f of FILES) expect(fs.existsSync(path.join(PUBLIC, f))).toBe(true);
    expect(isSelfOnly(path.join(PUBLIC, 'index.html'))).toBe(true);
    expect(isSelfOnly(path.join(PUBLIC, 'INDEX.HTML'))).toBe(true);
    expect(isSelfOnly(path.join(PUBLIC, 'js', '..', 'index.html'))).toBe(true);
    expect(isSelfOnly(PUBLIC + '/portal/../mcpconnect.html')).toBe(true);
    for (const no of [path.join(PUBLIC, 'portal', 'index.html'), path.join(PUBLIC, 'book.html'), path.join(PUBLIC, 'index.html.bak'),
      path.join(PUBLIC, '..', 'index.html'), 'index.html', '', null, undefined, 7, ['x']]) {
      expect(isSelfOnly(no)).toBe(false);
    }
    const res = { set: jest.fn() };
    expect(frameSelfOnly(res, path.join(PUBLIC, 'book.html'))).toBe(false);
    expect(res.set).not.toHaveBeenCalled();
    expect(frameSelfOnly(res, path.join(PUBLIC, 'index.html'))).toBe(true);
    expect(res.set.mock.calls).toEqual([['Content-Security-Policy', CSP], ['X-Frame-Options', 'SAMEORIGIN']]);
  });
});

describe('server.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const count = (re) => (src.match(re) || []).length;

  test('mounts the two senders of lib/shellFraming.js, and sends no file itself', () => {
    expect(src).toContain('const publicFiles = require("./lib/shellFraming");');
    expect(count(/^app\.use\(publicFiles\.publicStatic\(\)\);$/mg)).toBe(1);
    expect(count(/^app\.get\("\/:page", publicFiles\.publicPage\);$/mg)).toBe(1);
    // No sender of its own: nothing here hands a file, a stream or a file's bytes to a response.
    expect(count(/express\.static\(|\.sendFile\(|\.download\(|createReadStream\(|readFileSync\(|readFile\(|\.pipe\(/g)).toBe(0);
    // Nothing after the senders rewrites the two headers.
    expect(count(/Content-Security-Policy|X-Frame-Options|removeHeader\(/gi)).toBe(0);
  });

  test('the senders set the framing headers last, and hand sendFile no headers of its own', () => {
    const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'shellFraming.js'), 'utf8');
    expect(lib).toMatch(/res\.set\('Cache-Control', REVALIDATE\);\n      \}\n      frameSelfOnly\(res, filePath\);\n    \},/);
    expect(lib).toMatch(/const sendFile = \(\) => \{ frameSelfOnly\(res, filePath\); return res\.sendFile\(filePath\); \};/);
    // the one page publicPage sends rewritten for a brand's address (lib/brandedPage.js): same rule
    expect(lib).toMatch(/frameSelfOnly\(res, filePath\);\n    return res\.type\('html'\)\.send\(html\);/);
    expect((lib.match(/\.(send|end|write)\(/g) || []).length).toBe(1);
    expect((lib.match(/\.sendFile\(|express\.static\(/g) || []).length).toBe(2);
  });

  test('no route sends the shell or the pane by another road', () => {
    const dir = path.join(__dirname, '..', 'routes');
    const senders = fs.readdirSync(dir).filter((f) => f.endsWith('.js'))
      .filter((f) => /sendFile\(|express\.static\(/.test(fs.readFileSync(path.join(dir, f), 'utf8'))).sort();
    // Each sends ONE fixed file of its own (book.html, manage.html, appt.html / docs.html). A new name here: read what it sends.
    expect(senders).toEqual(['booking.js', 'manage.js', 'pages.js']);
    for (const f of senders) expect(fs.readFileSync(path.join(dir, f), 'utf8')).not.toMatch(/['"](index|mcpConnect|mcpConnections)\.html['"]/);
  });
});
