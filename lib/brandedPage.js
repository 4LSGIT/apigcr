// lib/brandedPage.js
//
/**
 * A page of public/ as a BRAND's address serves it: the same file with the
 * part that names the firm BEFORE any script runs — the title, the tab icons,
 * the logo — replaced by the brand's. A link preview (a phone's messages app,
 * a chat) reads only that static part, and so does the page while its list is
 * loading or when it ends on an error; public/docReq.html's own script fills
 * in the brand only once the case's list has answered.
 *
 * Only for a request whose host is a brand's (lib/hostBrand) and only for the
 * files listed here; every other request gets the file itself, byte for byte
 * (lib/shellFraming.js publicPage sends both). A brand that cannot be read,
 * or a file whose firm parts are not where this expects them, is the firm's
 * page — the file, unchanged — never an error and never half a swap.
 *
 * The brand's values go in as escaped text and attributes; a URL is http(s)
 * only (lib/pageBrand identity). Mirrors applyPageBrand in the page: the logo,
 * or the name as text without one, linked to the brand's site when it has one;
 * its icon or none; its colour; nothing of the firm's where the brand has no
 * value.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// public/docReq.html — the parts that name whose page it is, found by their
// SHAPE, never by the firm's own values (which live in the file alone): the
// <title> line, the run of tab-icon <link> lines, the #brand-head block, and
// the end of <head>. One of each, or the file is not the one this was written
// for (tests/brandedPage.test.js holds the file to that).
const DOCREQ = {
  title: /^[ \t]*<title>[^<\n]*<\/title>\n/gm,
  icons: /(?:^[ \t]*<link rel="(?:icon|apple-touch-icon)"[^>\n]*>\n)+/gm,
  head: /^[ \t]*<div id="brand-head">\n(?:(?![ \t]*<div)[^\n]*\n)*?[ \t]*<\/div>\n/gm,
  end: /^<\/head>\n/gm,
};
const once = (src, re) => (src.match(re) || []).length === 1;

function docReqFor(src, id) {
  if (!Object.values(DOCREQ).every((re) => once(src, re))) return null;   // not the file this was written for
  const mark = id.logo_url
    ? `<img class="logo brand-logo" src="${esc(id.logo_url)}" alt="${esc(id.name)}">`
    : `<div class="brand-name">${esc(id.name)}</div>`;
  const linked = id.site_url
    ? `<a href="${esc(id.site_url)}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none">${mark}</a>`
    : mark;
  return src
    .replace(DOCREQ.title, () => `  <title>${esc(id.name ? 'Documents Needed | ' + id.name : 'Documents Needed')}</title>\n`)
    .replace(DOCREQ.icons, () => (id.favicon_url ? `  <link rel="icon" href="${esc(id.favicon_url)}">\n` : ''))
    .replace(DOCREQ.head, () => `  <div id="brand-head">${linked}</div>\n`)
    .replace(DOCREQ.end, () => (/^#[0-9a-f]{6}$/i.test(String(id.accent_color || '')) ? `  <style>:root { --accent: ${id.accent_color}; }</style>\n` : '') + '</head>\n');
}

const PAGES = new Map([[path.join(PUBLIC, 'docReq.html').toLowerCase(), docReqFor]]);

/** Is this a brand's address asking for a page this file knows? Sync, never throws. */
function applies(req, filePath) {
  try {
    if (!PAGES.has(path.resolve(String(filePath)).toLowerCase())) return false;
    return !!require('./hostBrand').hostBrand(req);   // lazy require (convention)
  } catch (_) {
    return false;
  }
}

/**
 * The page's HTML for the brand whose host asked, or null = send the file.
 * `getDb` is the request's database (server.js attaches req.db only after the
 * page routes, so this asks lib/tenantDb as routes/pageLanding.js does).
 * Never throws.
 */
async function render(req, filePath, { getDb = (r) => require('./tenantDb').getDb(r.tenant) } = {}) {
  try {
    const build = PAGES.get(path.resolve(String(filePath)).toLowerCase());
    if (!build) return null;
    const { pageBrand, identity } = require('./pageBrand');   // lazy require (convention)
    const brand = await pageBrand(req, getDb(req), {});
    if (!brand) { warnUnread('no brand row for this host'); return null; }
    const html = build(await fs.promises.readFile(filePath, 'utf8'), identity(brand));
    if (html == null) console.warn('[brandedPage] ' + path.basename(filePath) + ': the firm parts are not where expected — sent unchanged');
    return html;
  } catch (err) {
    warnUnread(err);
    return null;
  }
}

// A brand's address being served the firm's page is the very thing this file
// exists to stop, so a failure here says so, each time (one request for one
// page of a brand's host; no state is kept to thin it).
function warnUnread(err) {
  console.warn('[brandedPage] the brand could not be read — the page was sent as the firm\'s:', (err && err.code) || (err && err.message) || err);
}

module.exports = { applies, render, docReqFor, DOCREQ };
