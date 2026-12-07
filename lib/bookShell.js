// lib/bookShell.js
//
// The booking widget shell (public/book.html) served at an address that is
// NOT /book/<slug> or /b/<slug> — a pinned address from host_routes
// (services/hostRouteService.js, served by routes/pageLanding.js).
//
// book.html reads its view slug from the last segment of location.pathname,
// which at a pinned address (acme.com/booknow) is the pin's path, not the
// view. So the server names the view in the document: two <meta> tags placed
// in <head>, read by book.html BEFORE it looks at the URL.
//
//   <meta name="yc-book-slug" content="<view slug>">
//   <meta name="yc-book-src"  content="<default src tag>">   (optional)
//
// A <meta>, not an inline <script>: nothing here is executable, and the two
// values are held to their own charsets before they are written (a slug is
// [A-Za-z0-9_-], a tag is lib/bookingSrc's SRC_TAG_RE), so nothing needs
// escaping. A value outside its charset is refused, never written.
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeSrcTag } = require('./bookingSrc');

const SHELL_PATH = path.join(__dirname, '..', 'public', 'book.html');
const SLUG_RE = /^[a-zA-Z0-9_-]{1,100}$/;   // routes/booking.js SLUG_RE
const HEAD_OPEN = '<head>';

let cached = null;   // { mtimeMs, html }

/** book.html's text, re-read when the file changes (a deploy replaces it). */
function shellHtml() {
  const st = fs.statSync(SHELL_PATH);
  if (!cached || cached.mtimeMs !== st.mtimeMs) {
    const html = fs.readFileSync(SHELL_PATH, 'utf8');
    if (html.split(HEAD_OPEN).length !== 2) throw new Error('book.html: expected exactly one <head>');
    cached = { mtimeMs: st.mtimeMs, html };
  }
  return cached.html;
}

/**
 * The shell with the view named in it.
 * @param {string} slug   booking view slug
 * @param {string} [src]  default attribution tag (used when the URL has none)
 * @returns {string} html
 */
function renderPinned(slug, src) {
  if (!SLUG_RE.test(String(slug || ''))) throw new Error('bookShell: bad view slug');
  let meta = `\n<meta name="yc-book-slug" content="${slug}">`;
  if (src != null && src !== '') {
    const tag = normalizeSrcTag(src);
    if (!tag) throw new Error('bookShell: bad src tag');
    meta += `\n<meta name="yc-book-src" content="${tag}">`;
  }
  return shellHtml().replace(HEAD_OPEN, HEAD_OPEN + meta);
}

module.exports = { renderPinned };
