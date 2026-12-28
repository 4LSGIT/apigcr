/**
 * Brands BR2c — the booking page shows its brand (Fred, 2026-12-07, during the
 * VMC cutover: the booked screen had lost the logo and sat left of the centred
 * footer; a branded view with no logo of its own showed none).
 *
 *   GET /api/book/:slug/config   logo_url / logo_link_url: the view's own, else
 *                                its brand's logo / website. An unbranded view
 *                                reads no brand. A
 *                                brand that cannot be read costs the logo, never
 *                                the page.
 *   public/book.html             on success the thank-you carries the view's
 *                                logo as its first child (an element, never
 *                                markup) and is centred.
 *
 * The route runs for real on a scripted database that throws on any statement
 * it does not know; the widget's handleBookResponse is lifted and run in a vm.
 * text-align is pinned on source here (jsdom applies no layout) and was proven
 * once in headless Chromium with getComputedStyle — see the slice's report.
 */
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'brands-br2c-test-signing-key'; // secret-scan: allow

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const express = require('express');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const brandService = require('../services/brandService');
const booking = require('../routes/booking');

const VIEW = Object.freeze({
  id: 5, slug: 'mediate', active: 1, provider_mode: 'fixed_one', provider_ids: [6],
  appt_type: 'Consultation', type_key: 'consultation', appt_length: 20, platform: 'telephone',
  buffer_min: 0, min_notice_min: 120, horizon_days: 30, granularity_min: 20, identity_mode: 'public',
  source_tag: null, collect_note: 0, confirm_template: null, confirm_sms: 0, confirm_email: 0, hook_id: null,
  title: 'Book a Mediation', subtitle: null, accent_color: null,
  logo_url: null, logo_link_url: null, thankyou_html: null, redirect_url: null, page_windows: null,
  footer_html: null, brand_id: null,
});
const BRAND = Object.freeze({
  id: 3, slug: 'vmc', name: 'Mediation Center', active: 1,
  logo_url: 'https://vmc.example/logo.svg', site_url: 'https://vmc.example/',
});

function makeDb({ view, brand = BRAND, brandThrows = false }) {
  const sql = [];
  return {
    sql,
    query: async (text, params = []) => {
      const flat = String(text).replace(/\s+/g, ' ').trim();
      sql.push(flat);
      if (flat === 'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1') {
        return [view && params[0] === view.slug ? [{ ...view }] : []];
      }
      if (/^SELECT user, weekday, DATE_FORMAT\(valid_from/.test(flat)) return [[]];
      if (flat === 'SELECT * FROM brands WHERE id = ? LIMIT 1') {
        if (brandThrows) throw new Error('brands is down');
        return [brand && Number(params[0]) === brand.id ? [{ ...brand }] : []];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}

let server, base, db;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(booking);
  server = http.createServer(app).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => { brandService.invalidate(); });

async function config(view, opts = {}) {
  db = makeDb({ view, ...opts });
  const res = await fetch(base + '/api/book/' + view.slug + '/config');
  return { status: res.status, body: await res.json(), sql: db.sql };
}
const brandReads = (sql) => sql.filter((s) => /FROM brands/.test(s)).length;

describe('GET /api/book/:slug/config — the logo: the view\'s own, else its brand\'s', () => {
  test('an unbranded view without a logo: no logo, and the brands table is never read', async () => {
    const r = await config(VIEW);
    expect(r.status).toBe(200);
    expect([r.body.logo_url, r.body.logo_link_url]).toEqual([null, null]);
    expect(brandReads(r.sql)).toBe(0);
  });

  test('an unbranded view keeps its own logo and link, byte for byte', async () => {
    const r = await config({ ...VIEW, logo_url: 'https://firm.example/l.png', logo_link_url: 'https://firm.example' });
    expect([r.body.logo_url, r.body.logo_link_url]).toEqual(['https://firm.example/l.png', 'https://firm.example']);
    expect(brandReads(r.sql)).toBe(0);
  });

  test('a branded view with neither: the brand\'s logo and website', async () => {
    const r = await config({ ...VIEW, brand_id: 3 });
    expect(r.status).toBe(200);
    expect([r.body.logo_url, r.body.logo_link_url]).toEqual(['https://vmc.example/logo.svg', 'https://vmc.example/']);
    expect(brandReads(r.sql)).toBe(1);
  });

  test('a branded view with both of its own: the view wins (its brand is still read, for the tab icon — BR10)', async () => {
    const r = await config({ ...VIEW, brand_id: 3, logo_url: 'https://view.example/v.png', logo_link_url: 'https://view.example' });
    expect([r.body.logo_url, r.body.logo_link_url]).toEqual(['https://view.example/v.png', 'https://view.example']);
    expect(brandReads(r.sql)).toBe(1);
  });

  test('each falls back on its own: the view\'s logo with the brand\'s link, and the reverse', async () => {
    const a = await config({ ...VIEW, brand_id: 3, logo_url: 'https://view.example/v.png' });
    expect([a.body.logo_url, a.body.logo_link_url]).toEqual(['https://view.example/v.png', 'https://vmc.example/']);
    brandService.invalidate();
    const b = await config({ ...VIEW, brand_id: 3, logo_link_url: 'https://view.example' });
    expect([b.body.logo_url, b.body.logo_link_url]).toEqual(['https://vmc.example/logo.svg', 'https://view.example']);
  });

  test('a brand with no logo, and a brand_id that names no row: no logo, the page still answers', async () => {
    const a = await config({ ...VIEW, brand_id: 3 }, { brand: { ...BRAND, logo_url: null, site_url: null } });
    expect([a.status, a.body.logo_url, a.body.logo_link_url]).toEqual([200, null, null]);
    brandService.invalidate();
    const b = await config({ ...VIEW, brand_id: 99 });
    expect([b.status, b.body.logo_url, b.body.logo_link_url]).toEqual([200, null, null]);
  });

  test('the brands read failing costs the logo, never the page', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await config({ ...VIEW, brand_id: 3 }, { brandThrows: true });
      expect(r.status).toBe(200);
      expect(r.body.title).toBe('Book a Mediation');
      expect([r.body.logo_url, r.body.logo_link_url]).toEqual([null, null]);
      expect(warn.mock.calls.some((c) => /brand read failed/.test(String(c[0])))).toBe(true);
    } finally { warn.mockRestore(); }
  });

  test('nothing of the brand but those values (and its tab icon, BR10) reaches the public answer', async () => {
    const r = await config({ ...VIEW, brand_id: 3 }, { brand: { ...BRAND, sms_from: '2487832000', email_from: 'send@vmc.example' } });
    const text = JSON.stringify(r.body);
    for (const leak of ['2487832000', 'send@vmc.example', '"slug"', 'brand_id', 'Mediation Center']) {
      expect([leak, text.includes(leak)]).toEqual([leak, false]);
    }
  });
});

// ── public/book.html ───────────────────────────────────────────────────────
const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');

function fnSrc(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`function ${name} unterminated`);
}

/** handleBookResponse in a stand-in page: #thankyou is a real-enough node. */
function booked(cfg, body) {
  const calls = [];
  const ty = {
    children: [], innerHTML: null,
    get firstChild() { return this.children[0] || null; },
    // as the DOM does: before `ref`, and at the END when ref is null
    insertBefore(node, ref) { calls.push(['insertBefore', ref]); const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(node); else this.children.splice(i, 0, node); },
  };
  const htmlChild = { html: true };
  Object.defineProperty(ty, 'innerHTML', { set(v) { this.children = [htmlChild]; this._html = v; }, get() { return this._html; } });
  const ctx = {
    cfg,
    E: (id) => (id === 'thankyou' ? ty : null),
    hide: (id) => calls.push(['hide', id]),
    show: (id) => calls.push(['show', id]),
    document: { createElement: (tag) => ({ tag, set src(v) { this._src = v; }, get src() { return this._src; } }) },
    window: { scrollTo: () => {} },
    scheduleResize: (f) => calls.push(['resize', f]),
    afterBooked: (u) => calls.push(['afterBooked', u]),
    finishSubmit: () => calls.push(['finishSubmit']),
    bookedExtras: () => calls.push(['bookedExtras']),   // leads L1: the local time + "Add to calendar" (tests/leadsL1.page.test.js)
    textsOffNote: () => false,                           // leads L2b: the texts-turned-off line (tests/leadsL2b.pages.test.js)
  };
  vm.createContext(ctx);
  vm.runInContext(fnSrc(SRC, 'handleBookResponse') + '\nhandleBookResponse(r);', Object.assign(ctx, { r: { ok: true, body: { success: true, ...body } } }));
  return { ty, calls, htmlChild };
}

describe('public/book.html — the booked screen', () => {
  test('with a logo: an <img> is the thank-you\'s first child, above the message, before the screen is shown', () => {
    const { ty, calls, htmlChild } = booked({ logo_url: 'https://vmc.example/logo.svg' }, { thankyou_html: '<p>Booked</p>' });
    expect(ty.innerHTML).toBe('<p>Booked</p>');
    expect(ty.children).toHaveLength(2);
    expect(ty.children[1]).toBe(htmlChild);
    const img = ty.children[0];
    expect([img.tag, img.className, img.id, img.alt, img.src]).toEqual(['img', 'state-logo', 'thankyou-logo', '', 'https://vmc.example/logo.svg']);
    const order = calls.map((c) => c[0]);
    expect(order.indexOf('insertBefore')).toBeLessThan(order.indexOf('show'));
    expect(calls).toContainEqual(['show', 'thankyou']);
    expect(calls).toContainEqual(['hide', 'main']);
  });

  test('the logo is set as a property on an element — a logo_url of markup stays text', () => {
    const evil = '"><img src=x onerror=alert(1)>';
    const { ty } = booked({ logo_url: evil }, {});
    expect(ty.children[0].src).toBe(evil);
    expect(ty.innerHTML).toBe('<p>Thank you — your appointment has been booked.</p>');
    expect(ty.innerHTML).not.toContain('onerror');
  });

  test('no logo (none on the view or its brand, or no config): the message alone', () => {
    for (const cfg of [{ logo_url: null }, { logo_url: '' }, {}, null]) {
      const { ty, calls } = booked(cfg, { thankyou_html: '<p>Booked</p>' });
      expect([JSON.stringify(cfg), ty.children.length]).toEqual([JSON.stringify(cfg), 1]);
      expect(calls.some((c) => c[0] === 'insertBefore')).toBe(false);
    }
  });

  test('the redirect and resize still follow the thank-you', () => {
    const { calls } = booked({ logo_url: 'https://vmc.example/logo.svg' }, { redirect_url: 'https://vmc.example/thanks' });
    const order = calls.map((c) => c[0]);
    expect(order.indexOf('show')).toBeLessThan(order.indexOf('resize'));
    expect(order.indexOf('resize')).toBeLessThan(order.indexOf('afterBooked'));
    expect(calls).toContainEqual(['afterBooked', 'https://vmc.example/thanks']);
  });

  test('the thank-you is centred, and its logo uses the centred state-logo rule (source pins)', () => {
    expect(SRC.match(/^\s*\.thankyou \{[^}]*\}/gm)).toEqual(['  .thankyou { padding: 24px 4px; text-align: center; }']);
    expect(SRC).toContain('.state-logo { display: block; margin: 0 auto 16px; max-height: 84px; max-width: 300px; }');
  });
});
