// tests/docReqBrand.test.js
//
/**
 * The document-request page is the page of its CASE's brand.
 *
 *   1. GET /api/public/docs/:caseId (the real route, scripted db; brandService
 *      and lib/pageBrand real) answers `brand`: null for a firm case and for
 *      anything that cannot be read; for a branded case, the
 *      seven values the page may print ('' where the brand has none, URLs only
 *      when http(s)), and nothing else of the row.
 *   2. public/docReq.html, BOOTED in jsdom (the harness of
 *      tests/clientUploadPages.landed.test.js: the page's one inline block
 *      eval'd, only fetch stubbed): with no brand the page is what it was —
 *      the firm's logo, link, title, three icons and Questions line; with a
 *      brand it shows only the brand's; the logo waits for the answer.
 *
 * jsdom applies no layout: that the logo is VISIBLE at phone widths (an SVG
 * with no size of its own) was checked in headless Chromium, not here.
 *
 * Run:  npx jest tests/docReqBrand.test.js
 */
'use strict';

jest.mock('../services/clientUploadCompletionService', () => ({ completeClientUpload: jest.fn() }));
jest.mock('../services/uploadTargetService', () => ({ issueClientUploadLink: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM, VirtualConsole } = require('jsdom');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const brandService = require('../services/brandService');

const VMC = {
  id: 7, slug: 'vmc', name: ' Virtual <Mediation> Center ', active: 1,
  logo_url: 'https://brand.test/logo.svg', site_url: 'https://brand.test/', favicon_url: 'https://brand.test/icon.png',
  phone: '2487832000', email: 'office@brand.test', public_url: 'https://go.brand.test',
  sms_from: '+15550001111', email_from: 'secret-sender@brand.test', postal_address: '1 Main St', staff_user: 6,
};
const STATE = { brand: null, cases: {}, failBrand: false, failCase: false };

const db = {
  query: jest.fn(async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(s)) {
      if (STATE.failBrand) throw new Error('brands unreadable');
      return [STATE.brand && Number(params[0]) === STATE.brand.id ? [{ ...STATE.brand }] : []];
    }
    if (s === 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1') {
      if (STATE.failCase) throw new Error('cases unreadable');
      return [params[0] in STATE.cases ? [{ brand_id: STATE.cases[params[0]] }] : []];
    }
    if (/FROM contacts co JOIN case_relate/.test(s)) return [params[0] in STATE.cases ? [{ contact_fname: 'Jane' }] : []];
    if (/FROM checkitems ci/.test(s)) return [[{ name: 'W2' }]];
    return [[]];
  }),
};

let server; let base;
beforeAll((done) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  seedPublicHosts([
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'go.brand.test', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  ]);
  const app = express();
  app.set('trust proxy', true);   // so each request below is its own address to the route's limiter
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.checklists'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { resetPublicHosts(); if (server.closeAllConnections) server.closeAllConnections(); server.close(done); });
beforeEach(() => {
  STATE.brand = { ...VMC }; STATE.cases = { BRANDCAS: 7, FIRMCASE: null, GONECASE: 9 };
  STATE.failBrand = false; STATE.failCase = false; brandService.invalidate();
});

let ip = 0;   // the route allows 10 a minute per address
const get = async (caseId, host = 'app.4lsg.com') => {
  const res = await fetch(`${base}/api/public/docs/${caseId}`, { headers: { 'x-original-host': host, 'x-forwarded-for': `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` } });
  return { status: res.status, body: await res.json() };
};

describe('GET /api/public/docs/:caseId — brand', () => {
  test('a branded case: exactly the seven printable values, trimmed; the colour only as #rrggbb', async () => {
    const { status, body } = await get('BRANDCAS');
    expect(status).toBe(200);
    expect(body).toEqual({
      name: 'Jane', items: ['W2'],
      brand: { name: 'Virtual <Mediation> Center', logo_url: 'https://brand.test/logo.svg', site_url: 'https://brand.test/', favicon_url: 'https://brand.test/icon.png', phone: '2487832000', email: 'office@brand.test', accent_color: '' },
    });
    STATE.brand = { ...VMC, accent_color: '#8C52FF' }; brandService.invalidate();
    expect((await get('BRANDCAS')).body.brand.accent_color).toBe('#8c52ff');
    STATE.brand = { ...VMC, accent_color: 'red;}' }; brandService.invalidate();
    expect((await get('BRANDCAS')).body.brand.accent_color).toBe('');
  });

  test('a firm case is the firm\'s on the app\'s and the firm\'s host (a brand\'s host does not answer for it: tests/docReqHostScope.test.js)', async () => {
    for (const host of ['app.4lsg.com', '4lsg.com']) {
      const { status, body } = await get('FIRMCASE', host);
      expect([host, status, body]).toEqual([host, 200, { name: 'Jane', items: ['W2'], brand: null }]);
    }
  });

  test('a branded case is its brand\'s on any host', async () => {
    for (const host of ['4lsg.com', 'go.brand.test']) expect((await get('BRANDCAS', host)).body.brand.name).toBe('Virtual <Mediation> Center');
  });

  test('what the brand lacks is the empty string; a URL that is not http(s) is no URL', async () => {
    STATE.brand = { id: 7, name: 'B', logo_url: 'javascript:alert(1)', site_url: null, favicon_url: 'data:image/png;base64,AA', phone: null, email: '' };
    expect((await get('BRANDCAS')).body.brand).toEqual({ name: 'B', logo_url: '', site_url: '', favicon_url: '', phone: '', email: '', accent_color: '' });
  });

  test('a brand that is gone, an unreadable brand, an unreadable case: the firm\'s page, still 200 with the list', async () => {
    expect((await get('GONECASE')).body).toEqual({ name: 'Jane', items: ['W2'], brand: null });
    STATE.failBrand = true;
    expect((await get('BRANDCAS')).body).toEqual({ name: 'Jane', items: ['W2'], brand: null });
    STATE.failBrand = false; STATE.failCase = true;
    expect((await get('BRANDCAS')).body).toEqual({ name: 'Jane', items: ['W2'], brand: null });
  });

  test('a case that does not exist is the 404 it was, with no brand read', async () => {
    db.query.mockClear();
    const { status, body } = await get('NOSUCH00');
    expect(status).toBe(404);
    expect(body.brand).toBeUndefined();
    expect(db.query.mock.calls.some(([s]) => /brand/.test(String(s)))).toBe(false);
  });
});

// ─── the page ───────────────────────────────────────────────────────────────
const DOCREQ = fs.readFileSync(path.join(__dirname, '..', 'public/docReq.html'), 'utf8');
const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });

function inlineScript(html) {
  const inline = [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(inline).toHaveLength(1);
  return inline[0];
}

/** Boot the page. `answer`: the list's JSON, or a status to fail with; `hold` keeps the answer pending until release(). */
async function boot({ answer, url = 'https://app.4lsg.com/docReq.html?case=BRANDCAS', hold = false } = {}) {
  const dom = new JSDOM(DOCREQ, { url, runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  DOMS.push(dom);
  const { window } = dom;
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  let release; const gate = hold ? new Promise((r) => { release = r; }) : Promise.resolve();
  window.fetch = async () => {
    await gate;
    if (answer === 'network') throw new TypeError('Failed to fetch');
    return typeof answer === 'number' ? { ok: false, status: answer, json: async () => ({}) } : { ok: true, status: 200, json: async () => answer };
  };
  window.eval(inlineScript(DOCREQ));
  const settle = () => new Promise((r) => window.setTimeout(r, 20));
  if (!hold) await settle();
  return { window, doc: window.document, errors, release: async () => { release(); await settle(); } };
}

const FIRM_HEAD = `
  <a href="https://legalsolutions.group" target="_blank" rel="noopener">
    <img class="logo" src="https://iili.io/Jy2nXHv.md.png" alt="Legal Solutions Group">
  </a>
  `;
const icons = (doc) => [...doc.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map((l) => l.getAttribute('href'));
const FIRM_ICONS = ['https://legalsolutions.group/assets/favicon-32.png', 'https://legalsolutions.group/assets/favicon-192.png', 'https://legalsolutions.group/assets/favicon-180.png'];
const note = (doc) => doc.getElementById('footer-note');
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const BRAND = { name: 'Virtual <Mediation> Center', logo_url: 'https://brand.test/logo.svg', site_url: 'https://brand.test/', favicon_url: 'https://brand.test/icon.png', phone: '2487832000', email: 'office@brand.test' };

describe('public/docReq.html — whose page', () => {
  test.each([['brand: null', { name: 'Jane', items: ['W2'], brand: null }], ['no brand key (an older server)', { name: 'Jane', items: ['W2'] }]])(
    'the firm (%s): the page as it was written — logo, link, title, icons, Questions line', async (_n, answer) => {
      const { doc, errors } = await boot({ answer });
      const head = doc.getElementById('brand-head');
      expect(head.innerHTML).toBe(FIRM_HEAD);
      expect(head.classList.contains('ready')).toBe(true);
      expect(doc.title).toBe('Documents Needed | Legal Solutions Group');
      expect(icons(doc)).toEqual(FIRM_ICONS);
      expect(text(note(doc))).toBe('Questions? Call our office at 248-417-9800 or email office@4lsg.com');
      expect(note(doc).style.display).toBe('');
      expect(doc.getElementById('main').style.display).toBe('block');
      expect(doc.getElementById('greeting').textContent).toBe('Hi Jane!');
      expect(errors).toEqual([]);
    });

  test('a brand: only the brand\'s logo, link, title, icon, phone and email', async () => {
    const { doc, errors } = await boot({ answer: { name: 'Jane', items: ['W2'], brand: BRAND } });
    const head = doc.getElementById('brand-head');
    expect(head.innerHTML).toBe('<a href="https://brand.test/" target="_blank" rel="noopener" style="color: inherit; text-decoration: none;"><img class="logo brand-logo" src="https://brand.test/logo.svg" alt="Virtual <Mediation> Center"></a>');
    expect(head.querySelector('mediation')).toBeNull();                        // a name is never markup
    expect(head.classList.contains('ready')).toBe(true);
    expect(doc.title).toBe('Documents Needed | Virtual <Mediation> Center');
    expect(icons(doc)).toEqual(['https://brand.test/icon.png']);
    expect(note(doc).innerHTML).toBe('Questions? Call our office at <a href="tel:2487832000">248-783-2000</a> or email <a href="mailto:office@brand.test">office@brand.test</a>');
    expect(doc.documentElement.outerHTML).not.toMatch(/legalsolutions|Legal Solutions|iili\.io|4lsg\.com|9800/);
    expect(doc.getElementById('greeting').textContent).toBe('Hi Jane!');
    expect(errors).toEqual([]);
  });

  test('a brand with no logo: its name as text; no site: no link; no icon: no icon at all', async () => {
    const { doc } = await boot({ answer: { name: 'Jane', items: [], brand: { ...BRAND, logo_url: '', site_url: '', favicon_url: '' } } });
    expect(doc.getElementById('brand-head').innerHTML).toBe('<div class="brand-name">Virtual &lt;Mediation&gt; Center</div>');
    expect(icons(doc)).toEqual([]);
  });

  test('values the page will not use as URLs even if a server sent them', async () => {
    const { doc } = await boot({ answer: { name: 'Jane', items: [], brand: { ...BRAND, logo_url: 'javascript:alert(1)', site_url: 'javascript:alert(2)', favicon_url: '//evil.example/i.png' } } });
    expect(doc.getElementById('brand-head').innerHTML).toBe('<div class="brand-name">Virtual &lt;Mediation&gt; Center</div>');
    expect(icons(doc)).toEqual([]);
    expect(doc.documentElement.outerHTML).not.toMatch(/javascript:|evil\.example/);
  });

  test('the Questions line: phone only, email only, neither (no line, never the firm\'s)', async () => {
    let { doc } = await boot({ answer: { name: 'J', items: [], brand: { ...BRAND, email: '' } } });
    expect(note(doc).innerHTML).toBe('Questions? Call our office at <a href="tel:2487832000">248-783-2000</a>');
    ({ doc } = await boot({ answer: { name: 'J', items: [], brand: { ...BRAND, phone: '' } } }));
    expect(note(doc).innerHTML).toBe('Questions? Email <a href="mailto:office@brand.test">office@brand.test</a>');
    ({ doc } = await boot({ answer: { name: 'J', items: [], brand: { ...BRAND, phone: '+44 20 7946 0958', email: '' } } }));
    expect(note(doc).innerHTML).toBe('Questions? Call our office at <a href="tel:+442079460958">+44 20 7946 0958</a>');
    ({ doc } = await boot({ answer: { name: 'J', items: [], brand: { ...BRAND, phone: '', email: '' } } }));
    expect(note(doc).style.display).toBe('none');
    expect(note(doc).textContent).toBe('');
  });

  test('the logo waits for the answer: not ready while the list is loading, ready once it is in', async () => {
    const env = await boot({ answer: { name: 'Jane', items: [], brand: BRAND }, hold: true });
    const head = env.doc.getElementById('brand-head');
    expect(head.classList.contains('ready')).toBe(false);
    expect(DOCREQ).toMatch(/#brand-head \{ visibility: hidden;[^}]*\}\s*#brand-head\.ready \{ visibility: visible; \}/);
    await env.release();
    expect(head.classList.contains('ready')).toBe(true);
    expect(head.querySelector('img').getAttribute('src')).toBe('https://brand.test/logo.svg');
  });

  test('a list that cannot be loaded, and a link with no case: the firm\'s logo shows with the error', async () => {
    for (const opts of [{ answer: 404 }, { answer: 429 }, { answer: 500 }, { answer: 'network' }, { answer: null }, { answer: {}, url: 'https://app.4lsg.com/docReq.html' }]) {
      const { doc, errors } = await boot(opts);
      const head = doc.getElementById('brand-head');
      expect(head.classList.contains('ready')).toBe(true);
      expect(head.innerHTML).toBe(FIRM_HEAD);
      expect(doc.getElementById('error-msg').style.display).toBe('block');
      expect(icons(doc)).toEqual(FIRM_ICONS);
      expect(errors).toEqual([]);
    }
  });

  test('a brand value the page chokes on costs the logo, never the list', async () => {
    const brand = { ...BRAND }; Object.defineProperty(brand, 'phone', { enumerable: true, get() { throw new Error('bad value'); } });
    const dom = await boot({ answer: { name: 'Jane', items: ['W2'], get brand() { return brand; } } });
    expect(dom.doc.getElementById('main').style.display).toBe('block');
    expect(dom.doc.getElementById('error-msg').style.display).not.toBe('block');
    expect(dom.doc.getElementById('brand-head').classList.contains('ready')).toBe(true);
  });

  test('the brand\'s colour replaces the firm\'s blue, through one variable; none, or not #rrggbb, leaves the blue', async () => {
    const accent = (doc) => doc.documentElement.style.getPropertyValue('--accent');
    expect(DOCREQ.split('var(--accent, #07ADEF)').length).toBe(7);                 // every use of the blue reads the variable
    expect(DOCREQ.split('#07ADEF').length).toBe(7);                                // and there is no other
    expect(accent((await boot({ answer: { name: 'J', items: [], brand: { ...BRAND, accent_color: '#8c52ff' } } })).doc)).toBe('#8c52ff');
    for (const c of ['', undefined, 'red', '#fff', '#8c52ff;background:url(x)', 7]) {
      expect([c, accent((await boot({ answer: { name: 'J', items: [], brand: { ...BRAND, accent_color: c } } })).doc)]).toEqual([c, '']);
    }
    expect(accent((await boot({ answer: { name: 'J', items: [], brand: null } })).doc)).toBe('');
  });

  test('a brand\'s logo has a definite height (an SVG may have no size of its own)', () => {
    expect(DOCREQ).toMatch(/\.logo\.brand-logo \{ height: 96px; width: auto; max-width: 220px; object-fit: contain; \}/);
  });
});
