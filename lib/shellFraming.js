// lib/shellFraming.js
//
// The shell may be framed only by its own origin (MCP OAuth P1a-4,
// ref/MCP_OAUTH_DESIGN.md §2 "Clickjacking the consent pane").
//
// The consent pane acts only when the shell is the top window. That check is
// worth nothing if another site can put the SHELL in a frame and draw over
// it: the pane would see a shell on top of it and act. So the shell — and the
// consent pane itself — answer with `frame-ancestors 'self'`, plus the older
// X-Frame-Options for browsers that read only that.
//
// Only the shell and the connector's two panes (the consent pane, and the
// connections page with its End buttons and settings). The booking widget (/book/…, /b/…) and external forms
// (/forms/render.html) are MEANT to be framed by other sites and must not get
// it; the other panes are framed by the shell (same origin) and are left as
// they were — a pane framed by a stranger has no shell to call
// (ref/plans.md: the same header for every pane).
//
// Decided by the FILE being sent, never by the request path: a path has many
// spellings that reach one file (/, /index.html, /index, percent-encoding,
// doubled slashes, another case on a case-blind disk) and a list of spellings
// is a list with a hole in it.
//
// The two senders of a file of public/ are HERE, not in server.js, so the
// test runs the very code production runs: publicStatic() (express.static
// with its setHeaders) and publicPage (the `/:page` route). Each sets the
// framing headers LAST, after its other headers, with the path it resolved.
// A third sender of public/ files belongs here too. publicPage also sends one
// page REWRITTEN for a brand's address (lib/brandedPage.js) — same headers.
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

const PUBLIC = path.join(__dirname, '..', 'public');
const FILES = ['index.html', 'mcpConnect.html', 'mcpConnections.html'];
// Compared without regard to case: macOS serves INDEX.HTML as index.html.
const FRAMED_BY_SELF_ONLY = new Set(FILES.map((f) => path.join(PUBLIC, f).toLowerCase()));

const isSelfOnly = (filePath) => typeof filePath === 'string' && FRAMED_BY_SELF_ONLY.has(path.resolve(filePath).toLowerCase());

/** Set the two headers on `res` when `filePath` is the shell or the consent pane. → whether it did. */
function frameSelfOnly(res, filePath) {
  if (!isSelfOnly(filePath)) return false;
  res.set('Content-Security-Policy', "frame-ancestors 'self'");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  return true;
}

const REVALIDATE = 'private, no-cache, must-revalidate';

/** express.static over public/. */
function publicStatic() {
  return express.static(PUBLIC, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.js')) {
        res.set('Content-Type', 'application/javascript');
      } else if (filePath.endsWith('.css')) {
        res.set('Content-Type', 'text/css');
      }
      // Page HTML must always be revalidated. express.static's default of
      // `public, max-age=0` already forces a conditional GET, but `public` allows
      // a shared proxy to hold a copy — `private, no-cache` removes that whole
      // class of "I refreshed and still got the old page".
      if (filePath.endsWith('.html')) {
        res.set('Cache-Control', REVALIDATE);
      }
      frameSelfOnly(res, filePath);
    },
  });
}

/** GET /:page → public/<page>.html when it exists; otherwise next(). */
function publicPage(req, res, next) {
  const filePath = path.join(PUBLIC, req.params.page + '.html');
  // One segment names one file IN public/: express decodes %2F in the segment,
  // so `/..%2Fviews%2Fv` would otherwise reach any .html in the image.
  if (req.params.page.includes('/') || path.dirname(filePath) !== PUBLIC) return next();
  if (!fs.existsSync(filePath)) return next();   // continue to normal routes
  // Same rule as the static middleware: HTML is always revalidated.
  res.set('Cache-Control', REVALIDATE);
  const sendFile = () => { frameSelfOnly(res, filePath); return res.sendFile(filePath); };
  // A brand's address asking for a page that names the firm before any script
  // runs (lib/brandedPage.js): the same file with the brand's title, icon and
  // logo. Anything else — and a brand that cannot be read — is the file.
  const branded = require('./brandedPage');   // lazy require (convention)
  if (!branded.applies(req, filePath)) return sendFile();
  return branded.render(req, filePath).then((html) => {
    if (html == null) return sendFile();
    frameSelfOnly(res, filePath);
    return res.type('html').send(html);
  }).catch(() => sendFile()).catch(next);
}

module.exports = { frameSelfOnly, isSelfOnly, FILES, publicStatic, publicPage };
