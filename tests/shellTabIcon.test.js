// tests/shellTabIcon.test.js
//
/**
 * The browser-tab icon of the staff app belongs to the firm that is signed in.
 *
 * A person with three firms open in one browser saw three identical tabs. A
 * firm now names its own icon in the "App tab icon URL" setting
 * (fe-app_favicon_url); blank keeps the YisraCase icon.
 *
 * Two layers, as tests/shellBrand.test.js:
 *   - the files: the three icon links the page ships, and the registry entry;
 *   - the behaviour: the real icon links, the real DEV block and the real
 *     `<script id="hdrBrand">` block, cut out of public/index.html and run in
 *     jsdom, in the order the page has them.
 *
 * jsdom draws no icon: what is proven here is the head the browser is given.
 */

'use strict';

const { JSDOM } = require('jsdom');
const { rawShellHtml } = require('./helpers/shellHtml');
const registry = require('../lib/settingsRegistry');

const RAW = rawShellHtml();
const CACHE = 'yc_shell_icon';
const SEL = 'link[rel="icon"], link[rel="apple-touch-icon"]';

function one(re, what) {
  const all = RAW.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')) || [];
  if (all.length !== 1) throw new Error(`${what}: expected one match, found ${all.length}`);
  return all[0];
}

const ICON_LINKS = RAW.match(/^[ \t]*<link rel="(?:icon|apple-touch-icon)"[^>]*>$/gm) || [];
const DEV_BLOCK = one(/<script>\s*if \(\['localhost', '127\.0\.0\.1', '\[::1\]'\]\.includes\(location\.hostname\)\) \{[\s\S]*?<\/script>/, 'the DEV icon block');
const LOGO_LINK = one(/<a href="[^"]*">\s*<img\s+class="hdr-logo"[\s\S]*?<\/a>/, 'the header logo link');
const BRAND_BLOCK = one(/<script id="hdrBrand">[\s\S]*?<\/script>/, 'the hdrBrand block');
const body = (block) => block.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');

// The page's own head links, then the DEV block, then the header and its
// script. `cached` is what localStorage holds before the script runs.
function boot({ cached, url = 'https://firm.example/' } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><head><title>YisraCase</title>\n${ICON_LINKS.join('\n')}\n</head><body><header id="appHeader"></header></body></html>`,
    { url, runScripts: 'outside-only' });
  const { window } = dom;
  const head = () => window.document.head.innerHTML;
  const shipped = head();
  if (cached !== undefined) window.localStorage.setItem(CACHE, cached);
  window.eval(body(DEV_BLOCK));
  const afterDev = head();
  window.document.getElementById('appHeader').innerHTML = LOGO_LINK;
  window.eval(body(BRAND_BLOCK) + '\n;window.__brand = { apply: ycShellLogoApply, pick: ycShellIconPick };');
  const links = () => [...window.document.querySelectorAll(SEL)];
  return {
    window, head, shipped, afterDev, links,
    hrefs: () => links().map((l) => l.getAttribute('href')),
    apply: window.__brand.apply, pick: window.__brand.pick,
    cache: () => window.localStorage.getItem(CACHE),
  };
}

const ICON = 'https://cdn.example/firm-icon.png';
const OTHER = 'https://cdn.example/other-icon.svg';
const BAD = [
  'javascript:alert(1)', 'data:image/png;base64,AAAA', '/assets/icon-32-dev.png', '//evil.example/x.png',
  'ftp://x.example/a.png', 'https://x.example/a b.png', 'https://x.example/a"b.png', "https://x.example/a'b.png",
  'https://x.example/<b>.png', 'https://x.example\\@evil.example/x.png', 'https://', 'icon.png',
  'https://x.example/' + 'a'.repeat(2048),
];
const NOT_TEXT = [1, true, null, [ICON], { href: ICON }];

describe('the files', () => {
  test('the page ships the three YisraCase icon links', () => {
    expect(ICON_LINKS.map((l) => l.trim())).toEqual([
      '<link rel="icon" type="image/png" sizes="32x32" href="/assets/icon-32.png">',
      '<link rel="icon" type="image/png" sizes="192x192" href="/assets/icon-192.png">',
      '<link rel="apple-touch-icon" sizes="180x180" href="/assets/icon-180.png">',
    ]);
    expect(RAW.match(/<link[^>]*rel="[^"]*icon[^"]*"/g)).toHaveLength(3);   // none the harness missed
  });

  test('the setting is a registered firm setting of type url, listed right after the header logo', () => {
    const def = registry.SETTINGS['fe-app_favicon_url'];
    expect(def).toMatchObject({ kind: 'firm', home: 'firm', section: 'identity', type: 'url', label: 'App tab icon URL' });
    expect(def.sort).toBeGreaterThan(registry.SETTINGS['fe-app_logo_url'].sort);
    const identity = Object.values(registry.SETTINGS).filter((s) => s.home === 'firm' && s.section === 'identity');
    const between = identity.filter((s) => s.sort > registry.SETTINGS['fe-app_logo_url'].sort && s.sort < def.sort);
    expect(between).toEqual([]);
  });

  test('the icon is set through attributes: the block builds no HTML', () => {
    expect(BRAND_BLOCK).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser/);
  });
});

describe('a firm with an icon', () => {
  test('every icon link points at it, without the sizes and type of the page\'s own files', () => {
    const b = boot();
    b.apply({ app_favicon_url: ICON });
    expect(b.links()).toHaveLength(3);
    expect(b.links().map((l) => l.getAttribute('rel'))).toEqual(['icon', 'icon', 'apple-touch-icon']);
    expect(b.hrefs()).toEqual([ICON, ICON, ICON]);
    for (const l of b.links()) {
      expect(l.hasAttribute('sizes')).toBe(false);
      expect(l.hasAttribute('type')).toBe(false);
    }
    expect(b.cache()).toBe(ICON);
  });

  test('the value is trimmed, and http is taken as the registry takes it', () => {
    const b = boot();
    b.apply({ app_favicon_url: `  ${ICON}  ` });
    expect(b.hrefs()).toEqual([ICON, ICON, ICON]);
    b.apply({ app_favicon_url: 'http://x.example/i.png' });
    expect(b.hrefs()).toEqual(Array(3).fill('http://x.example/i.png'));
  });

  test('the address is stored as written, never parsed as markup', () => {
    const b = boot();
    const v = 'https://cdn.example/i.png?a=1&amp;b=2&lt;';
    b.apply({ app_favicon_url: v });
    expect(b.hrefs()).toEqual([v, v, v]);
    expect(b.links()).toHaveLength(3);
    expect(b.window.document.head.children).toHaveLength(4);   // the title and the three links
  });

  test('a change of icon is repainted and re-remembered', () => {
    const b = boot();
    b.apply({ app_favicon_url: ICON });
    b.apply({ app_favicon_url: OTHER });
    expect(b.hrefs()).toEqual([OTHER, OTHER, OTHER]);
    expect(b.cache()).toBe(OTHER);
  });

  test('clearing the setting gives the links back exactly as the page wrote them', () => {
    const b = boot();
    b.apply({ app_favicon_url: ICON });
    b.apply({ app_favicon_url: OTHER });
    expect(b.head()).not.toBe(b.shipped);
    b.apply({ app_favicon_url: '' });
    expect(b.head()).toBe(b.shipped);
    expect(b.cache()).toBeNull();
  });

  test('a reload, and the sign-in dialog, show the remembered icon before any firm data', () => {
    const b = boot({ cached: ICON });
    expect(b.hrefs()).toEqual([ICON, ICON, ICON]);
    b.apply({});   // signed in to a firm that has none
    expect(b.head()).toBe(b.shipped);
    expect(b.cache()).toBeNull();
  });

  test('storage that throws does not stop the icon being painted', () => {
    const b = boot();
    const proto = Object.getPrototypeOf(b.window.localStorage);
    const set = proto.setItem;
    proto.setItem = () => { throw new Error('quota'); };
    try {
      expect(() => b.apply({ app_favicon_url: ICON })).not.toThrow();
      expect(b.hrefs()).toEqual([ICON, ICON, ICON]);
    } finally { proto.setItem = set; }
  });

  test('the logo settings do not move the icon, and the icon setting does not move the logo', () => {
    const b = boot();
    b.apply({ app_logo_url: OTHER, firm_logo_url: OTHER });
    expect(b.head()).toBe(b.shipped);
    b.apply({ app_favicon_url: ICON });
    expect(b.window.document.getElementById('hdrLogo').getAttribute('src')).toBe('/assets/icon-192.png');
  });
});

describe('a firm without one', () => {
  test('blank, spaces, a missing key and no settings at all leave the head untouched', () => {
    for (const settings of [{ app_favicon_url: '' }, { app_favicon_url: '   ' }, {}, null, undefined]) {
      const b = boot();
      b.apply(settings);
      expect(b.head()).toBe(b.shipped);
      expect(b.cache()).toBeNull();
    }
  });

  test('an address that is not http(s) leaves the head untouched and is not remembered', () => {
    for (const v of [...BAD, ...NOT_TEXT]) {
      const b = boot();
      expect(b.pick({ app_favicon_url: v })).toBe('');
      b.apply({ app_favicon_url: v });
      expect(b.head()).toBe(b.shipped);
      expect(b.cache()).toBeNull();
    }
  });

  test('a bad address after a good one gives the page\'s own links back', () => {
    for (const v of BAD) {
      const b = boot();
      b.apply({ app_favicon_url: ICON });
      b.apply({ app_favicon_url: v });
      expect(b.head()).toBe(b.shipped);
    }
  });

  test('a remembered value that is not http(s) is not painted', () => {
    for (const cached of [...BAD, '']) {
      const b = boot({ cached });
      expect(b.head()).toBe(b.shipped);
    }
  });
});

describe('the local dev server', () => {
  const DEV = ['/assets/icon-32-dev.png', '/assets/icon-192-dev.png', '/assets/icon-180-dev.png'];
  const local = (o = {}) => boot({ url: 'http://localhost:8080/', ...o });

  test('with no icon set, the DEV block\'s orange icons stay', () => {
    const b = local();
    expect(b.links().map((l) => new URL(l.href).pathname)).toEqual(DEV);
    expect(b.afterDev).not.toBe(b.shipped);
    b.apply({ app_favicon_url: '' });
    expect(b.head()).toBe(b.afterDev);
    expect(b.window.document.title).toBe('[DEV] YisraCase');
  });

  test('a firm icon shows there too, and clearing it brings the orange icons back', () => {
    const b = local();
    b.apply({ app_favicon_url: ICON });
    expect(b.hrefs()).toEqual([ICON, ICON, ICON]);
    b.apply({});
    expect(b.head()).toBe(b.afterDev);
  });

  test('on a real host the DEV block changes nothing', () => {
    const b = boot();
    expect(b.afterDev).toBe(b.shipped);
  });
});
