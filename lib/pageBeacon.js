// lib/pageBeacon.js
//
// The script a served landing page carries (leads L3d), and where it goes.
// Pure: no database, no request. routes/pageLanding.js servePage is the one
// caller — every way a page is served (/p/<slug>, a root slug, an address)
// ends there.
//
// WHAT THE SCRIPT DOES, in the visitor's browser:
//   1. Reports ONE visit per load: POST <this origin>/p/<slug>/visit with the
//      fixed value list of the booking page's report (public/book.html
//      visitValues): src, the three utm_ values of the page's own address,
//      'google' / 'facebook' when that address carries a gclid / fbclid (or
//      says ad=google / ad=facebook) — never the id — and the HOST NAME of
//      document.referrer. Never the page's address or its query string.
//      Nothing waits for it; a report that fails changes nothing.
//   2. Carries the page's own src / utm_ values and the ad flag onto the
//      page's links (<a href>) and frames (<iframe src>) that go to a booking
//      page on the SAME origin: /book/<slug>, /b/<slug>, or any same-origin
//      link the author marked with the attribute data-yc-carry (a booking
//      address such as /booknow cannot be told from any other path in the
//      browser). A value the link already has is kept; `c` is never read or
//      written; a link to another origin is never touched. So a visitor who
//      arrives from an advertisement and clicks through books with that
//      source, and the booking page's own report says so.
//
// WHY INLINE, NOT A FILE: a file would be one more path on the landing
// allowlist and one more route on every brand host that is routed by path
// (scripts/front-door/lib.js PUBLIC_ROUTE_PATHS) — a route that must exist
// before the deploy that names it. Inline needs neither, costs no second
// request, and a page is served `no-cache`, so the script is never older
// than the page. Nothing the app sends forbids it: a page is served with no
// Content-Security-Policy. A page whose OWN <meta> policy forbids inline
// scripts runs none of it and is not counted.
//
// WHERE IT GOES: straight after the document's opening — the doctype, <html>
// and <head> when the page has them, in that order, with only white space
// and comments between. That is the one place a tag can be added without
// reading the rest of the document: nothing is open there yet, so whatever
// the author wrote further down (an unclosed tag, "</body>" inside a script's
// string) cannot change what the added tag means, and the added tag cannot
// change what the author's markup means. After the doctype, never before: a
// page keeps its rendering mode. An opening that does not read exactly as
// above (a comment or tag that never ends, attribute syntax this file does
// not know) is NOT GUESSED AT: the page is served as stored, uncounted.
//
// In <head> the script runs before any link exists, so the carry watches the
// document being built (MutationObserver) and rewrites a link or frame as it
// is added — a frame's address is changed before its first load can answer,
// so the framed booking page is loaded, and reports its visit, once. One more
// pass when the document is complete covers a browser with no observer.
//
// ONE REPORT PER LOAD, whatever the page holds: the script sets a flag on its
// window and a second copy (a page pasted from another page's served source)
// does nothing. inject() adds nothing to a document that already opens with
// this page's tag.
'use strict';

const SLUG_RE = /^[a-z0-9-]{1,100}$/;      // services/pageService.js SLUG_RE
const MARKER = 'data-yc-visit';

// The browser's code. Sent as written (Function.prototype.toString), so it
// carries no comments and must never contain a closing script tag or the
// opening of a comment (checked below, at load).
function beacon() {
  var me = document.currentScript;
  var slug = me && me.getAttribute('data-yc-visit');
  if (!slug || window.__ycVisit) return;
  window.__ycVisit = 1;
  var MAX = 300;
  var KEYS = ['src', 'utm_source', 'utm_medium', 'utm_campaign'];
  var qs;
  try { qs = new URLSearchParams(location.search); } catch (e) { return; }
  function text(v) { return typeof v === 'string' && v && v.length <= MAX ? v : ''; }
  var own = {};
  var any = false;
  var i;
  for (i = 0; i < KEYS.length; i++) {
    var v = text(qs.get(KEYS[i]));
    if (v) { own[KEYS[i]] = v; any = true; }
  }
  var ad = qs.has('gclid') ? 'google' : (qs.has('fbclid') ? 'facebook' : '');
  if (!ad && (qs.get('ad') === 'google' || qs.get('ad') === 'facebook')) ad = qs.get('ad');
  if (ad) any = true;

  try {
    var body = {};
    for (i = 0; i < KEYS.length; i++) if (own[KEYS[i]]) body[KEYS[i]] = own[KEYS[i]];
    if (ad) body.ad = ad;
    try {
      if (document.referrer) {
        var h = text(new URL(document.referrer).hostname);
        if (h) body.ref = h;
      }
    } catch (e) {}
    fetch(location.origin + '/p/' + encodeURIComponent(slug) + '/visit', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(body)
    }).catch(function () {});
  } catch (e) {}

  if (!any) return;
  var BOOK = /^\/(?:book|b)\/[^\/]+\/?$/;
  function carry(el) {
    try {
      var attr = el.tagName === 'A' ? 'href' : (el.tagName === 'IFRAME' ? 'src' : '');
      if (!attr) return;
      var raw = el.getAttribute(attr);
      if (!raw) return;
      var u = new URL(raw, document.baseURI);
      if (u.origin !== location.origin) return;
      if (!BOOK.test(u.pathname) && !el.hasAttribute('data-yc-carry')) return;
      var p = u.searchParams;
      var changed = false;
      for (var k = 0; k < KEYS.length; k++) {
        if (own[KEYS[k]] && !p.has(KEYS[k])) { p.set(KEYS[k], own[KEYS[k]]); changed = true; }
      }
      if (ad && !p.has('ad') && !p.has('gclid') && !p.has('fbclid')) { p.set('ad', ad); changed = true; }
      if (!changed) return;
      var out = u.pathname + u.search + u.hash;
      if (new URL(out, document.baseURI).href !== u.href) out = u.href;
      el.setAttribute(attr, out);
    } catch (e) { return; }
  }
  function sweep(node) {
    if (!node || (node.nodeType !== 1 && node.nodeType !== 9)) return;
    if (node.nodeType === 1) carry(node);
    var list = node.querySelectorAll('a[href],iframe[src]');
    for (var j = 0; j < list.length; j++) carry(list[j]);
  }
  try {
    new MutationObserver(function (records) {
      for (var r = 0; r < records.length; r++) {
        var added = records[r].addedNodes;
        for (var a = 0; a < added.length; a++) sweep(added[a]);
      }
    }).observe(document, { childList: true, subtree: true });
  } catch (e) {}
  document.addEventListener('DOMContentLoaded', function () { sweep(document); });
}

const CODE = '(' + beacon.toString() + ')();';
if (/<\/script|<!--/i.test(CODE)) throw new Error('lib/pageBeacon.js: the script must not contain a closing script tag or a comment opening');

// The tag a page with this slug carries.
function tagFor(slug) {
  return '<script ' + MARKER + '="' + slug + '">' + CODE + '</script>';
}

const isSpace = (c) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
const isNameEnd = (c) => isSpace(c) || c === 0x3e || c === 0x2f;   // space, > or /

// The end of the start tag that begins at `i` ("<html" / "<head", already
// matched; `i` is just past the name) → the index after its ">", or -1 when
// the tag does not read as: attributes of the plain kind — a name, optionally
// = and a value in double quotes, in single quotes or bare — then ">".
// One pass, no backtracking.
function startTagEnd(html, i) {
  const n = html.length;
  for (;;) {
    let spaced = false;
    while (i < n && isSpace(html.charCodeAt(i))) { i++; spaced = true; }
    if (i >= n) return -1;
    let c = html.charCodeAt(i);
    if (c === 0x3e) return i + 1;
    if (!spaced) return -1;
    // an attribute name: anything but space " ' < > / =
    const nameStart = i;
    while (i < n) {
      c = html.charCodeAt(i);
      if (isSpace(c) || c === 0x22 || c === 0x27 || c === 0x3c || c === 0x3e || c === 0x2f || c === 0x3d) break;
      i++;
    }
    if (i === nameStart || i >= n) return -1;
    let j = i;
    while (j < n && isSpace(html.charCodeAt(j))) j++;
    if (j < n && html.charCodeAt(j) === 0x3d) {
      j++;
      while (j < n && isSpace(html.charCodeAt(j))) j++;
      if (j >= n) return -1;
      c = html.charCodeAt(j);
      if (c === 0x22 || c === 0x27) {
        const close = html.indexOf(c === 0x22 ? '"' : "'", j + 1);
        if (close < 0) return -1;
        i = close + 1;      // what follows is judged at the top: white space, or the end of the tag
      } else {
        const valueStart = j;
        while (j < n) {
          c = html.charCodeAt(j);
          if (isSpace(c) || c === 0x3e) break;
          if (c === 0x22 || c === 0x27 || c === 0x3c || c === 0x3d || c === 0x60) return -1;
          j++;
        }
        if (j === valueStart || j >= n) return -1;
        i = j;
      }
    }
  }
}

// Where the tag goes in `html` → an index, or -1 for a document whose opening
// this file will not guess at.
function insertionPoint(html) {
  const n = html.length;
  let i = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  let at = i;
  let seen = 0;            // 1 the doctype, 2 <html>, 3 <head>
  while (seen < 3) {
    while (i < n && isSpace(html.charCodeAt(i))) i++;
    if (html.startsWith('<!--', i)) {
      // "<!-->" and "<!--->" are whole comments to a browser; so is one ended by "--!>"
      if (html.startsWith('<!-->', i) || html.startsWith('<!--->', i)) return -1;
      const end = html.indexOf('-->', i + 4);
      if (end < 0) return -1;
      if (html.slice(i + 4, end + 3).includes('--!>')) return -1;
      i = end + 3;
      continue;
    }
    const word = html.slice(i, i + 9).toLowerCase();
    if (seen < 1 && word === '<!doctype') {
      const end = html.indexOf('>', i);
      if (end < 0) return -1;
      i = at = end + 1;
      seen = 1;
      continue;
    }
    const name = word.slice(0, 5);
    if ((name === '<html' && seen < 2) || name === '<head') {
      if (i + 5 >= n) return -1;
      if (!isNameEnd(html.charCodeAt(i + 5))) break;      // <header>, <html5-thing>: the body has begun
      const end = startTagEnd(html, i + 5);
      if (end < 0) return -1;
      i = at = end;
      seen = name === '<html' ? 2 : 3;
      continue;
    }
    break;
  }
  return at;
}

// `html` with the page's tag added → a string. Returned UNCHANGED when: it is
// not a non-empty string, the slug is not a page slug, the opening is not
// read (insertionPoint), or the tag already stands there. Never throws.
function inject(html, slug) {
  try {
    if (typeof html !== 'string' || html === '') return html;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return html;
    const at = insertionPoint(html);
    if (at < 0) return html;
    const tag = tagFor(slug);
    if (html.startsWith(tag, at)) return html;
    return html.slice(0, at) + tag + html.slice(at);
  } catch (_) {
    return html;
  }
}

module.exports = { inject, insertionPoint, tagFor, beacon, CODE, MARKER };
