/**
 * lib/bookShell.js + public/book.html — the booking widget at a pinned
 * address (hosts-routes S2).
 *
 * book.html used to take its view slug from the last path segment and nothing
 * else, so the widget served at acme.com/booknow asked for a view called
 * "booknow". The server now names the view in a <meta>, and the page reads
 * that first. Both halves are exercised here: what renderPinned writes, and
 * what the page's own first lines make of it (run in a vm against a stand-in
 * document — the block is lifted from the file by its two anchors, so a
 * rewrite that drops the meta read fails here).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const bookShell = require('../lib/bookShell');
const { normalizeSrcTag, SRC_TAG_RE } = require('../lib/bookingSrc');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');

describe('renderPinned', () => {
  test('names the view once, at the top of <head>; the rest of the file is untouched', () => {
    const html = bookShell.renderPinned('bk-consult');
    expect(html.split('<meta name="yc-book-slug" content="bk-consult">')).toHaveLength(2);
    expect(html.indexOf('<meta name="yc-book-slug"')).toBe(html.indexOf('<head>') + '<head>'.length + 1);
    expect(html.replace('\n<meta name="yc-book-slug" content="bk-consult">', '')).toBe(SRC);
    expect(html).not.toContain('<meta name="yc-book-src"');
  });

  test('a default tag is written normalized, after the slug', () => {
    const html = bookShell.renderPinned('Mediate_2', '  Ads-1 ');
    expect(html).toContain('<meta name="yc-book-slug" content="Mediate_2">\n<meta name="yc-book-src" content="ads-1">');
  });

  test('null or empty tag → no tag meta', () => {
    for (const t of [null, undefined, '']) expect(bookShell.renderPinned('x1', t)).not.toContain('<meta name="yc-book-src"');
  });

  test('a slug or tag outside its charset is refused, never written', () => {
    for (const slug of ['', 'a"b', 'a b', '"><script>', 'a/b', 'a'.repeat(101), null]) {
      expect(() => bookShell.renderPinned(slug)).toThrow(/bad view slug/);
    }
    for (const tag of ['"><script>', 'a b', '-lead', 'a'.repeat(31)]) {
      expect(() => bookShell.renderPinned('ok', tag)).toThrow(/bad src tag/);
    }
  });
});

describe('lib/bookingSrc — the one tag shape', () => {
  test('routes/booking.js validates with the same function', () => {
    expect(require('../routes/booking')._test.normalizeSrcTag).toBe(normalizeSrcTag);
    const bookingSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'booking.js'), 'utf8');
    expect(bookingSrc).not.toMatch(/SRC_TAG_RE\s*=/);
  });
  test('shape', () => {
    expect(normalizeSrcTag(' Ads_1 ')).toBe('ads_1');
    expect(normalizeSrcTag('-x')).toBeNull();
    expect(normalizeSrcTag(5)).toBeNull();
    expect(SRC_TAG_RE.test('a'.repeat(30))).toBe(true);
    expect(SRC_TAG_RE.test('a'.repeat(31))).toBe(false);
  });
});

describe('public/book.html — which view, which tag', () => {
  const START = '  // ── Context from the URL';
  const END = '  var REDIRECT_BEAT_MS';
  test('the block is where this test expects it', () => {
    expect(SRC.split(START)).toHaveLength(2);
    expect(SRC.split(END)).toHaveLength(2);
  });
  const block = SRC.slice(SRC.indexOf(START), SRC.indexOf(END));

  function context({ pathname, search = '', metas = {} }) {
    const ctx = {
      location: { pathname, search },
      URLSearchParams,
      document: {
        querySelector: (sel) => {
          const m = /^meta\[name="([^"]+)"\]$/.exec(sel);
          if (!m || !(m[1] in metas)) return null;
          return { getAttribute: (a) => (a === 'content' ? metas[m[1]] : null) };
        },
      },
    };
    vm.createContext(ctx);
    vm.runInContext(block, ctx);
    return { slug: ctx.slug, srcTag: ctx.srcTag, token: ctx.token };
  }

  test('/b/<slug> and /book/<slug>: the last path segment, as before', () => {
    expect(context({ pathname: '/b/bk-consult' })).toEqual({ slug: 'bk-consult', srcTag: '', token: '' });
    expect(context({ pathname: '/book/consult/', search: '?c=TOK&src=mailer' })).toEqual({ slug: 'consult', srcTag: 'mailer', token: 'TOK' });
  });

  test('a pinned address: the server-named view wins over the path', () => {
    expect(context({ pathname: '/booknow', metas: { 'yc-book-slug': 'bk-consult' } }).slug).toBe('bk-consult');
    expect(context({ pathname: '/', metas: { 'yc-book-slug': 'bk-consult' } }).slug).toBe('bk-consult');
    expect(context({ pathname: '/offers/book', metas: { 'yc-book-slug': 'mediate' } }).slug).toBe('mediate');
  });

  test('the default tag applies only when the URL carries none', () => {
    const metas = { 'yc-book-slug': 'bk-consult', 'yc-book-src': 'ads' };
    expect(context({ pathname: '/booknow', metas }).srcTag).toBe('ads');
    expect(context({ pathname: '/booknow', search: '?src=mailer', metas }).srcTag).toBe('mailer');
    expect(context({ pathname: '/booknow', metas: { 'yc-book-slug': 'bk-consult' } }).srcTag).toBe('');
  });

  test('an empty meta falls back to the path', () => {
    expect(context({ pathname: '/b/consult', metas: { 'yc-book-slug': '' } }).slug).toBe('consult');
  });
});
