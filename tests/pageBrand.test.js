// tests/pageBrand.test.js
//
/**
 * Whose page a public page is (lib/pageBrand.js), and the first two pages that
 * ask it: the video page (routes/videoLanding.js + views/v.html) and a short
 * link's dead-link page (routes/api.redirects.js). The /p dead ends are in
 * tests/pageLanding.originsep.test.js.
 *
 *   1. pageBrand — a stamped brand wins and a stamped null ends the search at
 *      the firm; else the serving host's brand; else the brand of the case the
 *      link is about; else the firm. Never throws.
 *   2. identity — trimmed values, '' for what the brand lacks, URLs only when
 *      http(s).
 *   3. /v/ — the firm's page is BYTE FOR BYTE what views/v.html always sent;
 *      on a brand's host, or for a case that has a brand, the head icons, the
 *      header, og:url and the canonical are the brand's and nothing of the
 *      firm's is left.
 *   4. /r/ dead link — the firm's page unchanged; a brand's page carries only
 *      the brand's logo / name / phone / email.
 *
 * The real routes on a scripted db; hosts are seeded in lib/publicHosts
 * (tests/helpers/publicHostsSeed) and the request names its host the way the
 * proxy does (x-original-host, front_door_mode off). brandService is real.
 *
 * Run:  npx jest tests/pageBrand.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const brandService = require('../services/brandService');
const firmConfig = require('../lib/firmConfig');
const { pageBrand, identity } = require('../lib/pageBrand');

const FIRM_HOST = '4lsg.com';
const BRAND_HOST = 'go.brand.test';
const VMC = {
  id: 7, slug: 'vmc', name: 'Virtual <Mediation> Center', active: 1,
  logo_url: 'https://brand.test/logo.svg?a=1&b=2', site_url: 'https://brand.test/', favicon_url: 'https://brand.test/icon.png',
  phone: '2487832000', email: 'office@brand.test', public_url: 'https://go.brand.test/',
};
const BRANDS = { rows: {}, fail: false };
const CASES = { VMCCASE1: 7, FIRMCASE: null, OTHERCAS: 9 };
const TOKEN = 'a'.repeat(32);

const videoRow = () => ({
  id: 7, slug: 'demo', title: 'Demo', description: '', gcs_video_url: 'https://storage.example/v.mp4',
  gcs_poster_url: null, gcs_gif_url: null, duration_seconds: 10,
  tags: null, related_video_ids: null, actions: null,
  access_level: 'public', is_published: 1, view_count: 0,
});

const seen = [];
const db = {
  query: jest.fn(async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    seen.push(s);
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(s)) {
      if (BRANDS.fail) throw new Error('brands unreadable');
      const row = BRANDS.rows[Number(params[0])];
      return [row ? [{ ...row }] : []];
    }
    if (s === 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1') {
      if (CASES.fail) throw new Error('cases unreadable');
      return [params[0] in CASES ? [{ brand_id: CASES[params[0]] }] : []];
    }
    if (/FROM videos WHERE slug = \?/i.test(s)) return [params[0] === 'demo' ? [videoRow()] : []];
    if (/FROM contacts WHERE contact_token = \?/i.test(s)) return [params[0] === TOKEN ? [{ contact_id: 42, contact_token: TOKEN }] : []];
    if (/FROM redirects/i.test(s)) return [[]];
    return [[]];
  }),
  withTransaction: jest.fn(async (fn) => fn({ query: async (sql) => (/INSERT INTO video_views/i.test(sql) ? [{ insertId: 555 }] : [[]]) })),
};

let server; let base;
beforeAll((done) => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  process.env.FIRM_URL = 'https://4lsg.com';
  firmConfig._test({ resetCache: true });
  seedPublicHosts([
    { id: 1, hostname: FIRM_HOST, is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: BRAND_HOST, is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  ]);
  const videoService = require('../services/videoService');
  // The case a ?ca= names, as the service resolves it (its SQL is proved in tests/videoService.mysql.test.js).
  jest.spyOn(videoService, 'primaryOfCase').mockImplementation(async (_db, caseId) => (caseId in CASES ? { contactId: 42, caseId } : null));
  jest.spyOn(videoService, 'resolveViewCase').mockImplementation(async (_db, _contactId, caseId) =>
    (caseId && caseId in CASES ? { caseId, certain: true, fromLink: true } : { caseId: null, certain: false, fromLink: false }));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/videoLanding'));
  app.use(require('../routes/api.redirects'));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  resetPublicHosts();
  firmConfig._test({ resetCache: true });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(() => { BRANDS.rows = { 7: { ...VMC } }; BRANDS.fail = false; delete CASES.fail; brandService.invalidate(); seen.length = 0; });

const reqOn = (host) => ({ headers: { 'x-original-host': host }, get: (h) => (String(h).toLowerCase() === 'host' ? host : undefined), hostname: host });
const on = (host, p) => fetch(base + p, { redirect: 'manual', headers: { 'x-original-host': host } });

// ─── 1. the rule ────────────────────────────────────────────────────────────
describe('pageBrand — whose page', () => {
  test('a stamped brand wins over the host; a stamped null is the firm even on a brand\'s host', async () => {
    BRANDS.rows[9] = { ...VMC, id: 9, name: 'Nine' };
    expect((await pageBrand(reqOn(BRAND_HOST), db, { stamped: 9 })).name).toBe('Nine');
    expect((await pageBrand(reqOn(FIRM_HOST), db, { stamped: 7 })).id).toBe(7);
    expect(await pageBrand(reqOn(BRAND_HOST), db, { stamped: null })).toBeNull();
    expect(await pageBrand(reqOn(BRAND_HOST), db, { stamped: null, caseId: 'VMCCASE1' })).toBeNull();
    expect(await pageBrand(reqOn(FIRM_HOST), db, { stamped: 404 })).toBeNull();          // no such brand: the firm, not the host's
  });

  test('no stamp: the serving host\'s brand — before the case the link is about', async () => {
    BRANDS.rows[9] = { ...VMC, id: 9, name: 'Nine' };
    expect((await pageBrand(reqOn(BRAND_HOST), db)).id).toBe(7);
    expect((await pageBrand(reqOn(BRAND_HOST), db, { caseId: 'OTHERCAS' })).id).toBe(7);
    expect((await pageBrand(reqOn(BRAND_HOST), db, { caseId: 'FIRMCASE' })).id).toBe(7);
    expect(seen.some((s) => /FROM cases/.test(s))).toBe(false);                             // the host decided: the case is not read
  });

  test('the firm\'s host, the app host, an unknown host: the case\'s brand, else the firm', async () => {
    for (const host of [FIRM_HOST, 'app.4lsg.com', 'nobody.example']) {
      expect([host, (await pageBrand(reqOn(host), db, { caseId: 'VMCCASE1' })).id]).toEqual([host, 7]);
      expect([host, await pageBrand(reqOn(host), db, { caseId: 'FIRMCASE' })]).toEqual([host, null]);
      expect([host, await pageBrand(reqOn(host), db, { caseId: 'NOSUCH00' })]).toEqual([host, null]);
      expect([host, await pageBrand(reqOn(host), db, { caseId: null })]).toEqual([host, null]);
      expect([host, await pageBrand(reqOn(host), db, { caseId: '' })]).toEqual([host, null]);
      expect([host, await pageBrand(reqOn(host), db)]).toEqual([host, null]);
    }
    expect(await pageBrand(reqOn(FIRM_HOST), db, { caseId: 'OTHERCAS' })).toBeNull();     // the case names a brand that has no row
    seen.length = 0;
    await pageBrand(reqOn(FIRM_HOST), db); await pageBrand(reqOn(FIRM_HOST), db, { caseId: null }); await pageBrand(reqOn(FIRM_HOST), db, { caseId: '' });
    expect(seen).toEqual([]);                                                               // no case named: nothing is read
  });

  test('never throws: unreadable brands or cases, no db, no request — the firm', async () => {
    BRANDS.fail = true;
    expect(await pageBrand(reqOn(BRAND_HOST), db)).toBeNull();
    expect(await pageBrand(reqOn(FIRM_HOST), db, { stamped: 7 })).toBeNull();
    BRANDS.fail = false; CASES.fail = true;
    expect(await pageBrand(reqOn(FIRM_HOST), db, { caseId: 'VMCCASE1' })).toBeNull();
    expect(await pageBrand(reqOn(BRAND_HOST), undefined)).toBeNull();
    expect(await pageBrand(undefined, db, { caseId: 'FIRMCASE' })).toBeNull();
  });
});

describe('identity — what a page prints for a brand', () => {
  test('trimmed values; the public address without its trailing slash', () => {
    expect(identity({ ...VMC, name: '  VMC  ', phone: ' 2487832000 ' })).toEqual({
      name: 'VMC', logo_url: VMC.logo_url, site_url: 'https://brand.test/', favicon_url: VMC.favicon_url,
      phone: '2487832000', email: 'office@brand.test', public_url: 'https://go.brand.test', accent_color: '',
    });
    // the colour: exactly #rrggbb, lower-cased — a page writes it into CSS
    expect(identity({ accent_color: ' #8C52FF ' }).accent_color).toBe('#8c52ff');
    for (const bad of ['8c52ff', '#8c52f', '#8c52ff0', 'red', '#8c52fg', '#333;}body{display:none', 'rgb(1,2,3)', null, 7]) expect([bad, identity({ accent_color: bad }).accent_color]).toEqual([bad, '']);
  });
  test('what the brand lacks is the empty string; a URL that is not http(s) is no URL', () => {
    const blank = { name: '', logo_url: '', site_url: '', favicon_url: '', phone: '', email: '', public_url: '', accent_color: '' };
    expect(identity(null)).toEqual(blank);
    expect(identity({ name: null, logo_url: 'javascript:alert(1)', site_url: '//evil.example', favicon_url: 'data:image/png;base64,AA', public_url: 'ftp://x' })).toEqual(blank);
  });
});

// ─── 3. the video page ──────────────────────────────────────────────────────
const TEMPLATE = fs.readFileSync(path.join(__dirname, '..', 'views', 'v.html'), 'utf8');
const FIRM_ICONS = `    <link rel="icon" type="image/png" sizes="32x32" href="https://legalsolutions.group/assets/favicon-32.png">
    <link rel="icon" type="image/png" sizes="192x192" href="https://legalsolutions.group/assets/favicon-192.png">
    <link rel="apple-touch-icon" sizes="180x180" href="https://legalsolutions.group/assets/favicon-180.png">`;
const FIRM_HEADER = `    <a href="https://legalsolutions.group/" target="_blank" rel="noopener">
      <img src="https://legalsolutions.group/assets/lsg-logo.webp"
           alt="Legal Solutions Group" width="200" height="88">
    </a>`;
const headerOf = (html) => (html.match(/<header class="vid-header">\n([\s\S]*?)\n\s*<\/header>/) || [])[1];
const iconsOf = (html) => html.split('\n').filter((l) => /rel="(?:icon|apple-touch-icon)"/.test(l)).join('\n');
const headBlockOf = (html) => (html.match(/<\/title>\n([\s\S]*?)\n\n\n {2}<meta property="og:title"/) || [])[1];
const sha = (s) => require('crypto').createHash('sha256').update(s).digest('hex');
const metaOf = (html, re) => (html.match(re) || [])[1];
const ogUrl = (html) => metaOf(html, /<meta property="og:url" content="([^"]*)">/);
const canonical = (html) => metaOf(html, /<link rel="canonical" href="([^"]*)">/);

describe('/v/ — the firm\'s page is what it always was', () => {
  test('the template holds the two slots and nothing of the firm\'s identity', () => {
    expect(TEMPLATE.split('{{HEAD_ICONS}}').length).toBe(2);
    expect(TEMPLATE.split('{{HEADER_HTML}}').length).toBe(2);
    expect(TEMPLATE).not.toMatch(/legalsolutions\.group|Legal Solutions Group|brand-logo|brand-name/);
  });

  test('with the firm\'s two blocks in the slots the template is the file as it stood before brands, to the byte', () => {
    // sha256 of views/v.html at dc7676a, the commit before the slots. A deliberate change to the
    // template's own text moves this figure; a change to what the FIRM gets in the two slots must not.
    const before = TEMPLATE.replace('{{HEAD_ICONS}}', FIRM_ICONS).replace('{{HEADER_HTML}}', FIRM_HEADER);
    expect(sha(before)).toBe('eed9f3a1d73be00826d74efbca5b977bbc25a9a833ca6bdbd05f3fc9e4931337');
  });

  test.each([['the firm\'s host', FIRM_HOST, '/v/demo'], ['the app host', 'app.4lsg.com', '/v/demo'], ['a firm case', FIRM_HOST, '/v/demo?ca=FIRMCASE'],
    ['a case that does not exist', FIRM_HOST, '/v/demo?ca=NOSUCH00']])('%s: the firm\'s icons, header and address, byte for byte', async (_n, host, p) => {
    const res = await on(host, p);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(iconsOf(html)).toBe(FIRM_ICONS);
    expect(headerOf(html)).toBe(FIRM_HEADER);
    expect(ogUrl(html)).toBe('https://4lsg.com/v/demo');
    expect(canonical(html)).toBe('https://4lsg.com/v/demo');
    expect(html).not.toMatch(/\{\{[A-Z_]+\}\}/);                                           // no slot left unfilled
    expect(html).not.toContain('brand.test');
  });

  test('a brand changes the icons, the header and the two addresses — and not one other byte of the page', async () => {
    const strip = (h) => h.replace(/var TOKEN   = "[^"]*";/, 'var TOKEN   = "";');   // the per-view track token
    const firm = await (await on(FIRM_HOST, '/v/demo')).text();
    const brand = await (await on(BRAND_HOST, '/v/demo')).text();
    expect(firm.split(FIRM_ICONS).length).toBe(2);
    expect(firm.split(FIRM_HEADER).length).toBe(2);
    const swapped = firm
      .replace(FIRM_ICONS, headBlockOf(brand))
      .replace(FIRM_HEADER, headerOf(brand))
      .split('https://4lsg.com/v/demo').join('https://go.brand.test/v/demo');
    expect(strip(firm)).not.toBe(firm);
    expect(strip(swapped)).toBe(strip(brand));
    // and the firm page is the template with the firm's two blocks where they always stood
    expect(firm.indexOf(FIRM_ICONS)).toBe(TEMPLATE.indexOf('{{HEAD_ICONS}}') + (firm.indexOf('</title>') - TEMPLATE.indexOf('</title>')));
  });
});

describe('/v/ — a brand\'s page', () => {
  const expectBrandPage = (html, base_ = 'https://go.brand.test') => {
    expect(iconsOf(html)).toBe('    <link rel="icon" href="https://brand.test/icon.png">');
    expect(headerOf(html)).toBe('    <a href="https://brand.test/" target="_blank" rel="noopener"><img class="brand-logo" src="https://brand.test/logo.svg?a=1&amp;b=2" alt="Virtual &lt;Mediation&gt; Center"></a>');
    expect(ogUrl(html)).toBe(`${base_}/v/demo`);
    expect(canonical(html)).toBe(`${base_}/v/demo`);
    expect(html).not.toMatch(/legalsolutions\.group|Legal Solutions Group|lsg-logo/);
    expect(html).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(html).not.toContain('<Mediation>');                                             // a name is never markup
    expect(headBlockOf(html)).toMatch(/^ {4}<link rel="icon" href="https:\/\/brand\.test\/icon\.png">\n {4}<style>\n[\s\S]*img\.brand-logo \{ height: 88px; width: auto; max-width: 200px; object-fit: contain; \}[\s\S]*<\/style>$/);
  };

  test('served on the brand\'s host — with no case, a firm case, another brand\'s case, a token viewer', async () => {
    for (const p of ['/v/demo', '/v/demo?ca=FIRMCASE', '/v/demo?ca=OTHERCAS', `/v/demo?ct=${TOKEN}`]) {
      const res = await on(BRAND_HOST, p);
      expect([p, res.status]).toEqual([p, 200]);
      expectBrandPage(await res.text());
    }
  });

  test('served on the firm\'s host for a case that has the brand (?ca=, and ?ct= with ?ca=)', async () => {
    for (const p of ['/v/demo?ca=VMCCASE1', `/v/demo?ct=${TOKEN}&ca=VMCCASE1`]) {
      const res = await on(FIRM_HOST, p);
      expect([p, res.status]).toEqual([p, 200]);
      expectBrandPage(await res.text());
    }
  });

  test('the address: the brand\'s own public_url, else its primary public host', async () => {
    BRANDS.rows[7].public_url = null; brandService.invalidate();
    expectBrandPage(await (await on(FIRM_HOST, '/v/demo?ca=VMCCASE1')).text(), `https://${BRAND_HOST}`);
    BRANDS.rows[7].public_url = 'https://videos.brand.test'; brandService.invalidate();
    expect(ogUrl(await (await on(BRAND_HOST, '/v/demo')).text())).toBe('https://videos.brand.test/v/demo');
  });

  test('a brand with no icon: no icon link at all — never the firm\'s', async () => {
    BRANDS.rows[7].favicon_url = null; brandService.invalidate();
    const html = await (await on(BRAND_HOST, '/v/demo')).text();
    expect(iconsOf(html)).toBe('');
    expect(headBlockOf(html)).toMatch(/^ {4}<style>/);
    expect(html).not.toContain('legalsolutions.group');
  });

  test('a brand with no logo: its name as text (escaped), linked to its site; no site: no link', async () => {
    BRANDS.rows[7].logo_url = '  '; brandService.invalidate();
    expect(headerOf(await (await on(BRAND_HOST, '/v/demo')).text()))
      .toBe('    <a class="brand-name" href="https://brand.test/" target="_blank" rel="noopener">Virtual &lt;Mediation&gt; Center</a>');
    BRANDS.rows[7].site_url = 'javascript:alert(1)'; brandService.invalidate();
    expect(headerOf(await (await on(BRAND_HOST, '/v/demo')).text())).toBe('    <span class="brand-name">Virtual &lt;Mediation&gt; Center</span>');
    BRANDS.rows[7].logo_url = VMC.logo_url; brandService.invalidate();
    expect(headerOf(await (await on(BRAND_HOST, '/v/demo')).text()))
      .toBe('    <img class="brand-logo" src="https://brand.test/logo.svg?a=1&amp;b=2" alt="Virtual &lt;Mediation&gt; Center">');
  });

  test('a case the view is not certain of gives no brand: the firm\'s page', async () => {
    require('../services/videoService').resolveViewCase.mockImplementationOnce(async () => ({ caseId: 'VMCCASE1', certain: false, fromLink: false }));
    const html = await (await on(FIRM_HOST, `/v/demo?ct=${TOKEN}`)).text();
    expect(headerOf(html)).toBe(FIRM_HEADER);
    expect(iconsOf(html)).toBe(FIRM_ICONS);
  });

  test('the brand unreadable: the firm\'s page, 200 — never an error on a public page', async () => {
    BRANDS.fail = true;
    const res = await on(BRAND_HOST, '/v/demo');
    expect(res.status).toBe(200);
    expect(headerOf(await res.text())).toBe(FIRM_HEADER);
  });

  test('a missing video on the brand\'s host is still the plain 404', async () => {
    const res = await on(BRAND_HOST, '/v/nope');
    expect(res.status).toBe(404);
  });
});

// ─── 4. a short link's dead-link page ───────────────────────────────────────
describe('/r/ — the dead-link page', () => {
  test('the firm\'s host: the firm\'s page, as before — its logo setting or the built-in one, its phone and email', async () => {
    for (const host of [FIRM_HOST, 'app.4lsg.com']) {
      const res = await on(host, '/r/gone');
      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain('alt="Legal Solutions Group"');
      expect(html).toContain('Questions? Call our office at <a href="tel:');
      expect(html).toContain('color: #07ADEF');
      expect(html).not.toContain('brand.test');
      expect(html).not.toContain('rel="icon"');
    }
  });

  test('every dead end on the firm\'s host is one page, reads no brand, and is never cached', async () => {
    expect((await on(FIRM_HOST, '/r/gone')).headers.get('cache-control')).toBe('no-store');
    const html = await (await on(FIRM_HOST, '/r/gone')).text();
    const again = await (await on(FIRM_HOST, '/r/Bad_Slug!')).text();
    expect(again).toBe(html);
    expect(seen.some((s) => /FROM brands/.test(s))).toBe(false);                            // the firm's host reads no brand
  });

  test('a brand\'s host: the brand\'s logo, name, icon, phone and email — nothing of the firm\'s', async () => {
    for (const p of ['/r/gone', '/r/Bad_Slug!']) {
      const res = await on(BRAND_HOST, p);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const html = await res.text();
      expect(html).toContain('<img class="logo" src="https://brand.test/logo.svg?a=1&amp;b=2" alt="Virtual &lt;Mediation&gt; Center">');
      expect(html).toContain('<link rel="icon" href="https://brand.test/icon.png">');
      expect(html).toContain('Questions? Call our office at <a href="tel:2487832000">(248) 783-2000</a> or email <a href="mailto:office@brand.test">office@brand.test</a>.');
      expect(html).toContain('This link is no longer available');
      expect(html).not.toMatch(/Legal Solutions Group|4lsg\.com|559-2400|iili\.io|07ADEF/);
      expect(html).not.toContain('<Mediation>');
    }
  });

  test('a brand with only a phone, only an email, neither; and no logo', async () => {
    BRANDS.rows[7].email = null; brandService.invalidate();
    let html = await (await on(BRAND_HOST, '/r/gone')).text();
    expect(html).toContain('Questions? Call our office at <a href="tel:2487832000">(248) 783-2000</a>.');
    expect(html).not.toContain('mailto:');
    BRANDS.rows[7].email = 'a&b@brand.test'; BRANDS.rows[7].phone = ''; brandService.invalidate();
    html = await (await on(BRAND_HOST, '/r/gone')).text();
    expect(html).toContain('Questions? Email <a href="mailto:a&amp;b@brand.test">a&amp;b@brand.test</a>.');
    expect(html).not.toContain('tel:');
    BRANDS.rows[7].email = ''; BRANDS.rows[7].logo_url = null; BRANDS.rows[7].favicon_url = null; brandService.invalidate();
    html = await (await on(BRAND_HOST, '/r/gone')).text();
    expect(html).not.toContain('Questions?');
    expect(html).not.toMatch(/tel:|mailto:|<img|rel="icon"/);
    expect(html).toContain('<div class="brand-name">Virtual &lt;Mediation&gt; Center</div>');
  });

  test('the heading takes the brand\'s colour when it has one; grey without, and for anything that is not #rrggbb', async () => {
    expect(await (await on(BRAND_HOST, '/r/gone')).text()).toContain('h1 { font-size: 22px; color: #333; margin-bottom: 12px; }');
    BRANDS.rows[7].accent_color = '#8C52FF'; brandService.invalidate();
    expect(await (await on(BRAND_HOST, '/r/gone')).text()).toContain('h1 { font-size: 22px; color: #8c52ff; margin-bottom: 12px; }');
    BRANDS.rows[7].accent_color = '#333;}</style><script>alert(1)</script>'; brandService.invalidate();
    const html = await (await on(BRAND_HOST, '/r/gone')).text();
    expect(html).toContain('h1 { font-size: 22px; color: #333; margin-bottom: 12px; }');
    expect(html).not.toContain('alert(1)');
    expect(await (await on(FIRM_HOST, '/r/gone')).text()).toContain('color: #07ADEF');
  });

  test('a phone that is not ten digits is printed as typed', async () => {
    BRANDS.rows[7].phone = '+44 20 7946 0958'; brandService.invalidate();
    const html = await (await on(BRAND_HOST, '/r/gone')).text();
    expect(html).toContain('<a href="tel:+442079460958">+44 20 7946 0958</a>');
  });

  test('the brand unreadable: the firm\'s page, still 404', async () => {
    BRANDS.fail = true;
    const res = await on(BRAND_HOST, '/r/gone');
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('alt="Legal Solutions Group"');
  });
});
