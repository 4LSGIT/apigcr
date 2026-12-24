/**
 * Brands BR10 — the booking and manage pages show their brand's tab icon.
 *
 *   GET /api/book/:slug/config   favicon_url: the view's brand's, else null. An
 *                                unbranded view reads no brand. (A view has no
 *                                icon of its own, so a branded view reads its
 *                                brand even when it has its own logo and link.)
 *   public/book.html             the three icon links take the brand's URL when
 *   public/manage.html           the answer carries an http(s) one — from the
 *                                view's config / the appointment's summary, and
 *                                from /api/manage-config on a dead slug or
 *                                token. Anything else leaves the firm's icons.
 *
 * GET /api/m/:token and /api/manage-config are pinned in
 * tests/brandsBr2.manage.test.js, which has their world.
 *
 * The route runs for real on a scripted database that throws on any statement
 * it does not know. The PAGES run for real: each file is loaded whole in jsdom
 * with its own script, a scripted fetch, and the address a visitor would have;
 * the assertions read the <link> elements of the document. Every wait is
 * bounded.
 */
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'brands-br10-test-signing-key'; // secret-scan: allow

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { JSDOM, VirtualConsole } = require('jsdom');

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
const ICON = 'https://vmc.example/favicon.ico';
const BRAND = Object.freeze({
  id: 3, slug: 'vmc', name: 'Mediation Center', active: 1,
  logo_url: 'https://vmc.example/logo.svg', site_url: 'https://vmc.example/', favicon_url: ICON,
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

describe('GET /api/book/:slug/config — favicon_url', () => {
  test('an unbranded view: the key is there and null, and the brands table is never read', async () => {
    const r = await config({ ...VIEW, logo_url: 'https://firm.example/l.png', logo_link_url: 'https://firm.example' });
    expect(r.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(r.body, 'favicon_url')).toBe(true);
    expect(r.body.favicon_url).toBeNull();
    expect(brandReads(r.sql)).toBe(0);
  });

  test('a branded view: its brand\'s icon', async () => {
    const r = await config({ ...VIEW, brand_id: 3 });
    expect([r.status, r.body.favicon_url]).toEqual([200, ICON]);
  });

  test('a branded view with its own logo and link still gets its brand\'s icon — and keeps its own logo', async () => {
    const r = await config({ ...VIEW, brand_id: 3, logo_url: 'https://view.example/v.png', logo_link_url: 'https://view.example' });
    expect([r.body.favicon_url, r.body.logo_url, r.body.logo_link_url]).toEqual([ICON, 'https://view.example/v.png', 'https://view.example']);
    expect(brandReads(r.sql)).toBe(1);
  });

  test('accent colour (BR15): the view\'s own, else its brand\'s, else null', async () => {
    const own = await config({ ...VIEW, brand_id: 3, accent_color: '#111111' }, { brand: { ...BRAND, accent_color: '#8c52ff' } });
    expect(own.body.accent_color).toBe('#111111');
    brandService.invalidate();
    const fromBrand = await config({ ...VIEW, brand_id: 3, accent_color: null }, { brand: { ...BRAND, accent_color: '#8c52ff' } });
    expect(fromBrand.body.accent_color).toBe('#8c52ff');
    brandService.invalidate();
    const none = await config({ ...VIEW, brand_id: 3, accent_color: null }, { brand: { ...BRAND, accent_color: null } });
    expect(none.body.accent_color).toBeNull();
    brandService.invalidate();
    brandService.invalidate();
    const badBrand = await config({ ...VIEW, brand_id: 3, accent_color: null }, { brand: { ...BRAND, accent_color: 'red;}' } });
    expect(badBrand.body.accent_color).toBeNull();                 // a brand's colour reaches a page only as #rrggbb
    brandService.invalidate();
    const firm = await config({ ...VIEW, accent_color: '#222222' });
    expect(firm.body.accent_color).toBe('#222222');
    const firmNone = await config({ ...VIEW, accent_color: null });
    expect(firmNone.body.accent_color).toBeNull();
  });

  test('a brand with no icon, and a brand_id that names no row: null, the page still answers', async () => {
    const a = await config({ ...VIEW, brand_id: 3 }, { brand: { ...BRAND, favicon_url: null } });
    expect([a.status, a.body.favicon_url]).toEqual([200, null]);
    brandService.invalidate();
    const b = await config({ ...VIEW, brand_id: 99 });
    expect([b.status, b.body.favicon_url]).toEqual([200, null]);
  });

  test('the brands read failing costs the icon, never the page', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await config({ ...VIEW, brand_id: 3 }, { brandThrows: true });
      expect([r.status, r.body.title, r.body.favicon_url]).toEqual([200, 'Book a Mediation', null]);
      // a view with its own logo and link keeps them when its brand cannot be read
      brandService.invalidate();
      const own = await config({ ...VIEW, brand_id: 3, logo_url: 'https://view.example/v.png', logo_link_url: 'https://view.example' }, { brandThrows: true });
      expect([own.status, own.body.logo_url, own.body.logo_link_url, own.body.favicon_url]).toEqual([200, 'https://view.example/v.png', 'https://view.example', null]);
      expect(warn.mock.calls.filter((c) => /brand read failed/.test(String(c[0]))).length).toBe(2);
    } finally { warn.mockRestore(); }
  });
});

// ── the pages, run whole ───────────────────────────────────────────────────
const PAGE = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const FIRM_ICONS = [
  ['icon', '32x32', 'image/png', 'https://legalsolutions.group/assets/favicon-32.png'],
  ['icon', '192x192', 'image/png', 'https://legalsolutions.group/assets/favicon-192.png'],
  ['apple-touch-icon', '180x180', null, 'https://legalsolutions.group/assets/favicon-180.png'],
];
const icons = (dom) => [...dom.window.document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')]
  .map((l) => [l.getAttribute('rel'), l.getAttribute('sizes'), l.getAttribute('type'), l.getAttribute('href')]);
const BRANDED = [['icon', null, null, ICON], ['icon', null, null, ICON], ['apple-touch-icon', null, null, ICON]];

/** Load a page as a visitor at `url`; `routes` maps a request path to { status, body }. → { dom, asked }. */
function open(name, url, routes) {
  const asked = [];
  const dom = new JSDOM(PAGE(name), {
    url, runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.scrollTo = () => {};
      w.fetch = (p) => {
        const pathOnly = String(p).split('?')[0];
        asked.push(pathOnly);
        const hit = routes[pathOnly];
        if (!hit) return Promise.reject(new Error('unscripted request: ' + p));
        return Promise.resolve({ ok: hit.status < 400, status: hit.status, json: () => Promise.resolve(hit.body) });
      };
    },
  });
  return { dom, asked };
}
/** Bounded: resolves once `visible` (an element id) has lost its `hidden` class, or throws after 2 s. */
async function shown(dom, id) {
  const until = Date.now() + 2000;
  for (;;) {
    const el = dom.window.document.getElementById(id);
    if (el && !el.classList.contains('hidden')) return;
    if (Date.now() > until) throw new Error(`#${id} never showed`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const BOOK_CFG = {
  title: 'Book a Mediation', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, footer_html: null,
  platform: 'telephone', appt_type: 'Consultation', appt_length: 20, identity_mode: 'public', collect_note: false,
  providers: null, horizon_days: 30,
  firm_tz: 'America/Detroit',   // T8d-3: without its zone the page shows its dead-link state (tests/bookingFirmTz.test.js)
};
const MANAGE_SUMMARY = {
  status: 'Scheduled',
  appt: { type: 'Mediation', platform: 'Zoom', start: '2030-01-08 10:00', length: 30, provider_name: 'Stuart', contact_first: 'Dana' },
  can_cancel: true, can_reschedule: true, can_modify: true, can_rebook: false,
  canceled_on: null, cutoff_min: 0, horizon_days: 30, others: [],
  fallback: { kind: 'none', url: null, button_text: null },
  logo_url: null, logo_link_url: null, accent_color: null, firm_phone: null,
  firm_tz: 'America/Detroit',   // T8d-3: as above
};
const DEAD_CFG = { fallback: { kind: 'none', url: null, button_text: null }, logo_url: null, logo_link_url: null, firm_phone: null };

describe('the pages as shipped carry the firm\'s three icons', () => {
  test.each(['book.html', 'manage.html'])('%s', (name) => {
    expect(icons(new JSDOM(PAGE(name)))).toEqual(FIRM_ICONS);
  });
});

describe('public/book.html', () => {
  const URL_ = 'https://book.example/b/mediate';
  const CONFIG = '/api/book/mediate/config';

  test('a branded view: all three icon links are the brand\'s, with the firm\'s size and type hints gone', async () => {
    const before = new JSDOM(PAGE('book.html'));
    const { dom } = open('book.html', URL_, { [CONFIG]: { status: 200, body: { ...BOOK_CFG, favicon_url: ICON } } });
    await shown(dom, 'main');
    expect(icons(dom)).toEqual(BRANDED);
    // replaced where they stood, in the head — nothing else of the head moved
    const heads = [before, dom].map((d) => [...d.window.document.head.children].map((e) => e.tagName + ':' + (e.getAttribute('rel') || e.getAttribute('name') || '')));
    expect(heads[1]).toEqual(heads[0]);
  });

  test('an unbranded view (null), and an answer without the key: the firm\'s icons, untouched', async () => {
    for (const extra of [{ favicon_url: null }, {}]) {
      const { dom } = open('book.html', URL_, { [CONFIG]: { status: 200, body: { ...BOOK_CFG, ...extra } } });
      await shown(dom, 'main');
      expect(icons(dom)).toEqual(FIRM_ICONS);
    }
  });

  test('a value that is not an http(s) URL is never put in a link', async () => {
    for (const bad of ['javascript:alert(1)', 'data:image/png;base64,AAAA', '/favicon.ico', '  ', 7, { href: ICON }, [ICON]]) {
      const { dom } = open('book.html', URL_, { [CONFIG]: { status: 200, body: { ...BOOK_CFG, favicon_url: bad } } });
      await shown(dom, 'main');
      expect([bad, icons(dom)]).toEqual([bad, FIRM_ICONS]);
    }
  });

  test('a dead slug: the icon comes from /api/manage-config', async () => {
    const { dom, asked } = open('book.html', URL_, {
      [CONFIG]: { status: 404, body: { status: 'error' } },
      '/api/manage-config': { status: 200, body: { ...DEAD_CFG, logo_url: 'https://vmc.example/logo.svg', favicon_url: ICON } },
    });
    await shown(dom, 'unavailable-logo');
    expect(asked).toEqual([CONFIG, '/api/manage-config']);
    expect(icons(dom)).toEqual(BRANDED);
  });

  test('a dead slug on the firm\'s host (null): the firm\'s icons', async () => {
    const { dom } = open('book.html', URL_, {
      [CONFIG]: { status: 404, body: { status: 'error' } },
      '/api/manage-config': { status: 200, body: { ...DEAD_CFG, logo_url: 'https://firm.example/logo.png', favicon_url: null } },
    });
    await shown(dom, 'unavailable-logo');
    expect(icons(dom)).toEqual(FIRM_ICONS);
  });
});

describe('public/manage.html', () => {
  const TOKEN = 'b'.repeat(32);
  const URL_ = 'https://book.example/m/' + TOKEN;
  const SUMMARY = '/api/m/' + TOKEN;

  test('a branded appointment: all three icon links are the brand\'s', async () => {
    const { dom } = open('manage.html', URL_, { [SUMMARY]: { status: 200, body: { ...MANAGE_SUMMARY, favicon_url: ICON } } });
    await shown(dom, 'main');
    expect(icons(dom)).toEqual(BRANDED);
  });

  test('an unbranded appointment (null), and an answer without the key: the firm\'s icons, untouched', async () => {
    for (const extra of [{ favicon_url: null }, {}]) {
      const { dom } = open('manage.html', URL_, { [SUMMARY]: { status: 200, body: { ...MANAGE_SUMMARY, ...extra } } });
      await shown(dom, 'main');
      expect(icons(dom)).toEqual(FIRM_ICONS);
    }
  });

  test('an attended branded appointment (the terminal screen) keeps the brand\'s icon', async () => {
    const { dom } = open('manage.html', URL_, { [SUMMARY]: { status: 200, body: {
      ...MANAGE_SUMMARY, status: 'Attended', can_cancel: false, can_reschedule: false, can_modify: false, favicon_url: ICON } } });
    await shown(dom, 'state-terminal');
    expect(icons(dom)).toEqual(BRANDED);
  });

  test('a value that is not an http(s) URL is never put in a link', async () => {
    for (const bad of ['javascript:alert(1)', '//vmc.example/favicon.ico', 7, [ICON]]) {
      const { dom } = open('manage.html', URL_, { [SUMMARY]: { status: 200, body: { ...MANAGE_SUMMARY, favicon_url: bad } } });
      await shown(dom, 'main');
      expect([bad, icons(dom)]).toEqual([bad, FIRM_ICONS]);
    }
  });

  test('a dead token: the icon comes from /api/manage-config', async () => {
    const { dom, asked } = open('manage.html', URL_, {
      [SUMMARY]: { status: 404, body: { status: 'error' } },
      '/api/manage-config': { status: 200, body: { ...DEAD_CFG, logo_url: 'https://vmc.example/logo.svg', favicon_url: ICON } },
    });
    await shown(dom, 'invalid-logo');
    expect(asked).toEqual([SUMMARY, '/api/manage-config']);
    expect(icons(dom)).toEqual(BRANDED);
  });

  test('a dead token on the firm\'s host (null): the firm\'s icons', async () => {
    const { dom } = open('manage.html', URL_, {
      [SUMMARY]: { status: 404, body: { status: 'error' } },
      '/api/manage-config': { status: 200, body: { ...DEAD_CFG, logo_url: 'https://firm.example/logo.png', favicon_url: null } },
    });
    await shown(dom, 'invalid-logo');
    expect(icons(dom)).toEqual(FIRM_ICONS);
  });
});
