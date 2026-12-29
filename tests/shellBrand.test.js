// tests/shellBrand.test.js
//
/**
 * The shell's own brand belongs to the firm that is signed in.
 *
 * The header logo, its link, the tab title and the installed-app name were
 * 4LSG's, written into the page: another firm saw 4LSG's logo and a link to
 * 4LSG's app. Now the link is the app's own root, the titles say YisraCase, and
 * the logo is the firm's "App header logo" setting, else its firm logo, else
 * the YisraCase mark.
 *
 * Two layers:
 *   - the files: what the page, the manifest and the registry say;
 *   - the behaviour: the real `<script id="hdrBrand">` block and the real header
 *     markup, cut out of public/index.html and run in jsdom.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { rawShellHtml } = require('./helpers/shellHtml');
const registry = require('../lib/settingsRegistry');

const ROOT = path.join(__dirname, '..');
const RAW = rawShellHtml();
const MARK = '/assets/icon-192.png';
const CACHE = 'yc_shell_logo';

function one(re, what) {
  const all = RAW.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')) || [];
  if (all.length !== 1) throw new Error(`${what}: expected one match, found ${all.length}`);
  return all[0];
}

const LOGO_LINK = one(/<a href="[^"]*">\s*<img\s+class="hdr-logo"[\s\S]*?<\/a>/, 'the header logo link');
const BRAND_BLOCK = one(/<script id="hdrBrand">[\s\S]*?<\/script>/, 'the hdrBrand block');

// The real markup and the real script, in the order the page has them. `cached`
// is what localStorage holds before the script runs.
function boot({ cached } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><header id="appHeader"></header></body></html>',
    { url: 'https://firm.example/', runScripts: 'outside-only' });
  const { window } = dom;
  if (cached !== undefined) window.localStorage.setItem(CACHE, cached);
  window.document.getElementById('appHeader').innerHTML = LOGO_LINK;
  window.eval(BRAND_BLOCK.replace(/^<script id="hdrBrand">/, '').replace(/<\/script>$/, '')
    + '\n;window.__brand = { pick: ycShellLogoPick, apply: ycShellLogoApply, ok: ycShellLogoOk };');
  const img = window.document.getElementById('hdrLogo');
  return { window, img, src: () => img.getAttribute('src'), brand: window.__brand, cache: () => window.localStorage.getItem(CACHE) };
}

describe('the files', () => {
  test('the logo links to the app\'s own root and starts as the YisraCase mark', () => {
    expect(LOGO_LINK).toMatch(/^<a href="\/">/);
    expect(LOGO_LINK).toContain(`src="${MARK}"`);
    expect(LOGO_LINK).toContain('id="hdrLogo"');
    expect(LOGO_LINK).toContain('alt="YisraCase"');
  });

  test('no 4LSG name, host or logo file in the header, the title or the manifest', () => {
    const header = one(/<header id="appHeader">[\s\S]*?<\/header>/, 'the header');
    for (const text of [header, BRAND_BLOCK]) {
      expect(text).not.toMatch(/4lsg|legalsolutions|lsg-logo/i);
    }
    expect(one(/<title>[^<]*<\/title>/, 'the title')).toBe('<title>YisraCase</title>');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/assets/manifest.json'), 'utf8'));
    expect(manifest.name).toBe('YisraCase');
    expect(manifest.short_name).toBe('YisraCase');
    const reset = fs.readFileSync(path.join(ROOT, 'public/reset-password.html'), 'utf8');
    expect(reset.match(/<title>[^<]*<\/title>/)[0]).toBe('<title>Reset Password — YisraCase</title>');
  });

  test('loadFirmData paints the logo from the settings it has just stored', () => {
    const fn = one(/async function loadFirmData\(\) \{[\s\S]*?\n\}\n/, 'loadFirmData');
    const stored = fn.indexOf('window.firmData.settings    = data.settings    || {};');
    const painted = fn.indexOf('ycShellLogoApply(window.firmData.settings);');
    expect(stored).toBeGreaterThan(-1);
    expect(painted).toBeGreaterThan(stored);
  });

  test('the setting is a registered firm setting of type url, listed after the firm logo', () => {
    const def = registry.SETTINGS['fe-app_logo_url'];
    expect(def).toMatchObject({ kind: 'firm', home: 'firm', section: 'identity', type: 'url' });
    expect(def.sort).toBeGreaterThan(registry.SETTINGS['fe-firm_logo_url'].sort);
    expect(def.sort).toBeLessThan(registry.SETTINGS['fe-firm_phone'].sort);
  });

  test('a wide logo is held to the header: every rule that sets its height sets a maximum width', () => {
    const rules = RAW.match(/#appHeader(?:\.hdr-fit-p\d)? \.hdr-logo \{[^}]*\}/g);
    const sized = rules.map((r) => [Number(r.match(/height:\s*(\d+)px/)[1]), Number((r.match(/max-width:\s*(\d+)px/) || [])[1])]);
    expect(sized).toEqual([[40, 160], [24, 72], [32, 96], [28, 84]]);   // in file order; never wider than 4:1, 3:1 on a phone
    expect(rules[0]).toMatch(/object-fit:\s*contain/);   // a wider image is drawn smaller, never cropped or stretched
  });
});

describe('which logo', () => {
  const APP = 'https://cdn.example/app-wide.png';
  const FIRM = 'https://cdn.example/firm-tall.png';

  test('the app header logo wins, then the firm logo, then the mark', () => {
    const { brand } = boot();
    expect(brand.pick({ app_logo_url: APP, firm_logo_url: FIRM })).toBe(APP);
    expect(brand.pick({ firm_logo_url: FIRM })).toBe(FIRM);
    expect(brand.pick({ app_logo_url: '', firm_logo_url: FIRM })).toBe(FIRM);
    expect(brand.pick({ app_logo_url: '   ', firm_logo_url: `  ${FIRM}  ` })).toBe(FIRM);
    expect(brand.pick({})).toBe(MARK);
    expect(brand.pick(null)).toBe(MARK);
    expect(brand.pick(undefined)).toBe(MARK);
  });

  test('an address that is not http(s) is passed over, never shown', () => {
    const { brand } = boot();
    const bad = [
      'javascript:alert(1)', 'data:image/png;base64,AAAA', '/assets/lsg-logo.webp', '//evil.example/x.png',
      'ftp://x.example/a.png', 'https://x.example/a b.png', 'https://x.example/a"b.png', "https://x.example/a'b.png",
      'https://x.example/<b>.png', 'https://x.example\\@evil.example/x.png', 'https://', 'x',
      'https://x.example/' + 'a'.repeat(2048),
    ];
    for (const v of bad) {
      expect(brand.ok(v)).toBe(false);
      expect(brand.pick({ app_logo_url: v, firm_logo_url: FIRM })).toBe(FIRM);
      expect(brand.pick({ app_logo_url: v })).toBe(MARK);
    }
    // a value that is not text at all (the settings map JSON-parses its values)
    for (const v of [1, true, null, ['https://x.example/a.png'], { href: APP }]) {
      expect(brand.ok(v)).toBe(false);
      expect(brand.pick({ app_logo_url: v, firm_logo_url: FIRM })).toBe(FIRM);
    }
    expect(brand.ok('http://x.example/a.png')).toBe(true);     // the registry's url type takes http too
    expect(brand.ok('HTTPS://X.EXAMPLE/A.PNG')).toBe(true);
  });
});

describe('painting', () => {
  const APP = 'https://cdn.example/app-wide.png';
  const FIRM = 'https://cdn.example/firm-tall.png';

  test('a first visit shows the mark until firm data arrives, then the firm\'s logo, and remembers it', () => {
    const b = boot();
    expect(b.src()).toBe(MARK);
    expect(b.cache()).toBeNull();
    b.brand.apply({ app_logo_url: APP, firm_logo_url: FIRM });
    expect(b.src()).toBe(APP);
    expect(b.cache()).toBe(APP);
  });

  test('a reload paints the remembered logo before any firm data', () => {
    const b = boot({ cached: APP });
    expect(b.src()).toBe(APP);
  });

  test('a remembered value that is not http(s) is not painted', () => {
    for (const cached of ['javascript:alert(1)', '/assets/other.png', '', 'data:image/svg+xml,<svg onload=alert(1)>']) {
      expect(boot({ cached }).src()).toBe(MARK);
    }
  });

  test('a firm that clears both settings goes back to the mark and the remembered logo is forgotten', () => {
    const b = boot({ cached: APP });
    b.brand.apply({ app_logo_url: '', firm_logo_url: '' });
    expect(b.src()).toBe(MARK);
    expect(b.cache()).toBeNull();
  });

  test('a firm that changes its logo is repainted and re-remembered', () => {
    const b = boot({ cached: APP });
    b.brand.apply({ firm_logo_url: FIRM });
    expect(b.src()).toBe(FIRM);
    expect(b.cache()).toBe(FIRM);
  });

  test('an image that fails to load is replaced by the mark', () => {
    const b = boot();
    b.brand.apply({ app_logo_url: APP });
    expect(b.src()).toBe(APP);
    b.img.dispatchEvent(new b.window.Event('error'));
    expect(b.src()).toBe(MARK);
  });

  test('the mark failing to load does not loop', () => {
    const b = boot();
    let sets = 0;
    const real = b.img.setAttribute.bind(b.img);
    b.img.setAttribute = (...a) => { sets++; return real(...a); };
    b.img.dispatchEvent(new b.window.Event('error'));
    b.img.dispatchEvent(new b.window.Event('error'));
    expect(sets).toBe(0);
    expect(b.src()).toBe(MARK);
  });

  test('storage that throws does not stop the logo being painted', () => {
    const b = boot();
    const proto = Object.getPrototypeOf(b.window.localStorage);
    const set = proto.setItem;
    proto.setItem = () => { throw new Error('quota'); };
    try {
      expect(() => b.brand.apply({ app_logo_url: APP })).not.toThrow();
      expect(b.src()).toBe(APP);
    } finally { proto.setItem = set; }
  });
});
