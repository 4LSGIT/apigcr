/**
 * Leads L1b — the picture of a booking link's preview (lib/shellMeta.js
 * previewImage / bookHtml / book).
 *
 * L1 wrote og:image from the view's or the brand's LOGO. A brand whose logo is
 * an SVG previewed with a picture most apps do not draw, as a small card. Now:
 *   the view's share image, else its brand's  → og:image + summary_large_image
 *   else the view's logo, else the brand's    → og:image + summary — unless
 *                                               that logo is an SVG: no picture
 * No og:image:width / height is ever written (the size of a picture nobody
 * fetched is not known). A stored share image that lib/shareImageUrl would
 * refuse (a row written by hand) is passed over, not written.
 *
 * Run:  npx jest tests/leadsL1b.preview.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const shellMeta = require('../lib/shellMeta');
const brandService = require('../services/brandService');
const frontDoor = require('../lib/frontDoor');
const { BRAND, primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');

const BOOK_FILE = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');
const VIEW_SQL = 'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1';
const HOSTS = [
  { id: 1, hostname: 'pub.firm.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
];

const SVG = 'https://vmc.example/assets/logo-mark.svg';
const CARD = 'https://vmc.example/assets/og-card.png';
const VIEW_CARD = 'https://vmc.example/assets/mediate-card.jpg';

function makeDb({ view, brand }) {
  return {
    query: async (text, p = []) => {
      const flat = String(text).replace(/\s+/g, ' ').trim();
      if (flat === VIEW_SQL) return [view ? [{ ...view }] : []];
      if (flat === 'SELECT * FROM brands WHERE id = ? LIMIT 1') return [brand ? [structuredClone({ ...brand, id: p[0] })] : []];
      throw new Error('unscripted statement: ' + flat);
    },
  };
}
const headOf = (html) => new JSDOM(html).window.document.head;
const metaOf = (html) => Object.fromEntries([...headOf(html).querySelectorAll('meta[property], meta[name]')]
  .map((m) => [m.getAttribute('property') || m.getAttribute('name'), m.getAttribute('content')]));
// tenant: what server.js puts on every request (the entry) — the host's kind is judged for it
const reqFor = (host, urlPath = '/book/mediate') => ({ headers: { host }, hostname: host, path: urlPath, tenant: require('../lib/tenant').implicit() });
const pictureOf = (m) => ['og:image' in m ? m['og:image'] : null, m['twitter:card']];

beforeEach(async () => {
  delete process.env.FRONT_DOOR_MODE;
  brandService.invalidate();
  await primeFirm();
  seedPublicHosts(HOSTS);
  frontDoor._test({ reset: true });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => resetFirm());

describe('previewImage — which picture, and whether it is a wide card', () => {
  const p = (o) => shellMeta.previewImage(o);

  test('the order: the view\'s share image, the brand\'s, the view\'s logo, the brand\'s', () => {
    const all = { viewShare: VIEW_CARD, brandShare: CARD, viewLogo: 'https://v.example/logo.png', brandLogo: 'https://b.example/logo.png' };
    expect(p(all)).toEqual({ image: VIEW_CARD, large: true });
    expect(p({ ...all, viewShare: null })).toEqual({ image: CARD, large: true });
    expect(p({ ...all, viewShare: null, brandShare: null })).toEqual({ image: 'https://v.example/logo.png', large: false });
    expect(p({ ...all, viewShare: '', brandShare: '', viewLogo: '' })).toEqual({ image: 'https://b.example/logo.png', large: false });
    expect(p({})).toEqual({ image: '', large: false });
    expect(p()).toEqual({ image: '', large: false });
  });

  test('a share image outranks a logo of the VIEW (the live case: the view carries the SVG as its own logo)', () => {
    expect(p({ brandShare: CARD, viewLogo: SVG, brandLogo: SVG })).toEqual({ image: CARD, large: true });
  });

  test('an SVG logo with no share image: no picture — and the brand\'s raster logo is NOT put in the view\'s place', () => {
    expect(p({ viewLogo: SVG })).toEqual({ image: '', large: false });
    expect(p({ brandLogo: SVG })).toEqual({ image: '', large: false });
    expect(p({ viewLogo: 'https://v.example/L.SVG?v=2' })).toEqual({ image: '', large: false });
    // the page shows the view's logo, else the brand's; the preview asks the same one
    expect(p({ viewLogo: SVG, brandLogo: 'https://b.example/logo.png' })).toEqual({ image: '', large: false });
  });

  test('a stored share image the rule refuses is passed over, never written: the next candidate is used', () => {
    for (const bad of ['http://vmc.example/og-card.png', SVG, 'https://vmc.example/a b.png', 'javascript:alert(1)', '/assets/og-card.png', 5, {}]) {
      expect([bad, p({ viewShare: bad, brandShare: CARD })]).toEqual([bad, { image: CARD, large: true }]);
      expect([bad, p({ brandShare: bad, viewLogo: 'https://v.example/logo.png' })]).toEqual([bad, { image: 'https://v.example/logo.png', large: false }]);
      expect([bad, p({ viewShare: bad })]).toEqual([bad, { image: '', large: false }]);
    }
  });
});

describe('bookHtml — the card type follows the picture', () => {
  const args = { title: 'Book a Mediation', description: 'D', url: 'https://vmc.example/book/mediate' };

  test('large with a picture → summary_large_image; a small picture, or none → summary', () => {
    expect(pictureOf(metaOf(shellMeta.bookHtml(BOOK_FILE, { ...args, image: CARD, large: true })))).toEqual([CARD, 'summary_large_image']);
    expect(pictureOf(metaOf(shellMeta.bookHtml(BOOK_FILE, { ...args, image: CARD, large: false })))).toEqual([CARD, 'summary']);
    expect(pictureOf(metaOf(shellMeta.bookHtml(BOOK_FILE, { ...args, image: CARD })))).toEqual([CARD, 'summary']);
    expect(pictureOf(metaOf(shellMeta.bookHtml(BOOK_FILE, { ...args, image: '', large: true })))).toEqual([null, 'summary']);
    expect(pictureOf(metaOf(shellMeta.bookHtml(BOOK_FILE, { ...args, image: 'not a url', large: true })))).toEqual([null, 'summary']);
  });

  test('exactly one twitter:card and at most one og:image; no width, height or type of a picture nobody fetched', () => {
    const html = shellMeta.bookHtml(BOOK_FILE, { ...args, image: CARD, large: true });
    expect(html.match(/name="twitter:card"/g)).toHaveLength(1);
    expect(html.match(/property="og:image"/g)).toHaveLength(1);
    expect(html).not.toMatch(/og:image:(?:width|height|type|alt)|twitter:image/);
  });

  test('the address is escaped into its attribute', () => {
    const html = shellMeta.bookHtml(BOOK_FILE, { ...args, image: 'https://x.example/card.png?a=1&b=2', large: true });
    expect(html).toContain('<meta property="og:image" content="https://x.example/card.png?a=1&amp;b=2">');
    expect(metaOf(html)['og:image']).toBe('https://x.example/card.png?a=1&b=2');
  });
});

describe('book() — read from the view and its brand', () => {
  const VMC = { ...BRAND, active: 1, logo_url: SVG, share_image_url: null };
  const MEDIATE = { title: 'Book a Mediation', subtitle: null, logo_url: SVG, brand_id: 3, share_image_url: null };
  const head = async (view, brand, host = 'vmc.example') => metaOf(await shellMeta.book(reqFor(host), makeDb({ view, brand }), 'mediate'));

  test('today\'s live rows (an SVG logo on the view and on the brand, no share image): NO picture, a small card, everything else written', async () => {
    const m = await head(MEDIATE, VMC);
    expect(pictureOf(m)).toEqual([null, 'summary']);
    expect(m).toMatchObject({ 'og:title': 'Book a Mediation', 'og:type': 'website', 'og:url': 'https://vmc.example/book/mediate',
      'og:description': 'Book an appointment with Mediation Center.' });
  });

  test('the brand gets a share image: every view of the brand previews with it, as a wide card', async () => {
    expect(pictureOf(await head(MEDIATE, { ...VMC, share_image_url: CARD }))).toEqual([CARD, 'summary_large_image']);
    expect(pictureOf(await head({ ...MEDIATE, logo_url: null }, { ...VMC, share_image_url: CARD }))).toEqual([CARD, 'summary_large_image']);
  });

  test('a view\'s own share image wins over its brand\'s', async () => {
    expect(pictureOf(await head({ ...MEDIATE, share_image_url: VIEW_CARD }, { ...VMC, share_image_url: CARD }))).toEqual([VIEW_CARD, 'summary_large_image']);
  });

  test('a view of the firm (no brand row exists for the firm): its own share image is the only one it can have', async () => {
    const firm = { title: 'Free Consult', subtitle: null, logo_url: 'https://firm.example/logo.png', brand_id: null };
    expect(pictureOf(await head(firm, null, 'pub.firm.example'))).toEqual(['https://firm.example/logo.png', 'summary']);
    expect(pictureOf(await head({ ...firm, share_image_url: 'https://firm.example/card.png' }, null, 'pub.firm.example')))
      .toEqual(['https://firm.example/card.png', 'summary_large_image']);
  });

  test('a database without the columns (before the migration): the row has no such key, and the preview is L1\'s, minus an SVG', async () => {
    const old = { title: 'Book a Mediation', subtitle: null, logo_url: 'https://vmc.example/logo.png', brand_id: 3 };
    const oldBrand = { ...BRAND, active: 1 };
    delete oldBrand.share_image_url;
    expect(pictureOf(await head(old, oldBrand))).toEqual(['https://vmc.example/logo.png', 'summary']);
  });

  test('a brand that cannot be read costs its share image and logo, never the page; the view\'s own share image is still written', async () => {
    const failing = (view) => ({
      query: async (text) => {
        const flat = String(text).replace(/\s+/g, ' ').trim();
        if (flat === VIEW_SQL) return [[{ ...view }]];
        throw new Error('scripted failure');
      },
    });
    const none = metaOf(await shellMeta.book(reqFor('vmc.example'), failing({ ...MEDIATE, logo_url: null }), 'mediate'));
    expect(pictureOf(none)).toEqual([null, 'summary']);
    expect(none['og:title']).toBe('Book a Mediation');
    brandService.invalidate();
    const own = metaOf(await shellMeta.book(reqFor('vmc.example'), failing({ ...MEDIATE, share_image_url: VIEW_CARD }), 'mediate'));
    expect(pictureOf(own)).toEqual([VIEW_CARD, 'summary_large_image']);
  });
});
