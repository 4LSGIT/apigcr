// tests/leadsL3a.pages.test.js
//
/**
 * Leads L3a — public/book.html reports ONE visit per page load. The page is
 * run whole in jsdom from its own markup and inline script, driven on the
 * rendered controls only.
 *
 * Held here:
 *   - one report, after the config loaded, to the page's own view — also at a
 *     pinned address, where the path does not name the view
 *   - a FIXED list of values: the tag, the three utm_ values, the ad flag and
 *     the referrer's HOST NAME. Never the contact token (?c=), never a click
 *     id, never this page's address, its query string or any other parameter
 *   - a report that fails — rejected, an error status, not JSON, never
 *     answered, a fetch that throws — changes nothing: the page boots, shows
 *     no error and books
 *   - the booking POST carries of the visit only the answer's token, as
 *     `visit` (leads L3c, tests/leadsL3c.pages.test.js): no click id
 *   - the answer's token lives in a variable: no cookie, no browser storage
 *   - a page whose config did not load reports nothing
 *
 * jsdom applies no CSS; nothing here is a layout claim (the report shows
 * nothing). Mutation-checked by jest's exit code (leads L3a report).
 *
 * Run:  npx jest tests/leadsL3a.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const RAW = fs.readFileSync(path.join(__dirname, '..', 'public', 'book.html'), 'utf8');
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAA';            // a placeholder of the contact token's length, all upper case — not a real one
const CLICK = 'CLICKIDCLICKIDCLICKID';
const VISIT_TOKEN = 'BBBBBBBBBBBBBBBBBBBBBB';

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
/** Wait (bounded) until pred() holds. */
async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error('never happened: ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const DAY = '2026-07-07';
const SLOT = DAY + ' 14:30';
const CFG = {
  title: 'Book', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, favicon_url: null, footer_html: null,
  platform: 'telephone', appt_type: 'Consult', appt_length: 30, identity_mode: 'public', collect_note: false,
  horizon_days: 30, bookable_dates: [DAY], page_expired: false, providers: null, ts: 1, sig: 'x', firm_tz: 'America/Detroit',
};
const BOOKED = { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null };

/**
 * Open the page at `url`. `visit` is how the visit route answers:
 *   { status, body }   an answer          'reject'   a rejected fetch
 *   'throw'            fetch itself throws for that path
 *   'never'            a promise that never settles
 *   'notjson'          200 whose body is not JSON
 */
function open({ url = 'https://book.example.test/book/mediate', referrer, visit = { status: 200, body: { v: VISIT_TOKEN } }, config = { status: 200, body: CFG }, html = RAW, slug = 'mediate' } = {}) {
  const asked = [];
  const routes = {
    [`GET /api/book/${slug}/config`]: config,
    [`GET /api/book/${slug}/slots`]: { status: 200, body: { success: true, slots: [SLOT] } },
    [`GET /api/book/${slug}/contact`]: { status: 404, body: {} },
    [`POST /api/book/${slug}`]: { status: 200, body: BOOKED },
  };
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e && e.message)));
  const dom = new JSDOM(html, {
    url, ...(referrer ? { referrer } : {}), runScripts: 'dangerously', virtualConsole: vc,
    beforeParse(w) {
      w.eval('(() => { const R = Date, T = R.parse("2026-07-02T16:00:00.000Z"); globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();');
      w.scrollTo = () => {};
      w.addEventListener('error', (e) => errors.push(String(e.message)));
      w.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String(e.reason)));
      w.fetch = (p, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        const key = method + ' ' + String(p).split('?')[0];
        asked.push({ method, url: String(p), init, text: init.body == null ? null : String(init.body), body: init.body ? JSON.parse(init.body) : null });
        if (key === `POST /api/book/${slug}/visit`) {
          if (visit === 'throw') throw new Error('fetch threw');
          if (visit === 'reject') return Promise.reject(new Error('network down'));
          if (visit === 'never') return new Promise(() => {});
          if (visit === 'notjson') return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token <')) });
          return Promise.resolve({ ok: visit.status < 400, status: visit.status, json: () => Promise.resolve(visit.body) });
        }
        const hit = routes[key];
        if (!hit) return Promise.reject(new Error('unscripted request: ' + key));
        return Promise.resolve({ ok: hit.status < 400, status: hit.status, json: () => Promise.resolve(hit.body) });
      };
    },
  });
  OPEN.push(dom.window);
  const doc = dom.window.document;
  const visible = (id) => !doc.getElementById(id).classList.contains('hidden');
  const click = (el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  const set = (id, v) => { const el = doc.getElementById(id); el.value = v; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  return {
    dom, doc, asked, errors, visible, click, set,
    visits: () => asked.filter((r) => r.method === 'POST' && /\/visit$/.test(r.url)),
    bookings: () => asked.filter((r) => r.method === 'POST' && !/\/visit$/.test(r.url)),
    booted: () => until(() => visible('main'), 'the page booted'),
    err: () => (doc.getElementById('err-msg').classList.contains('show') ? doc.getElementById('err-msg').textContent : null),
    /** From a booted page to a made booking. */
    async book() {
      click(doc.querySelector('#date-strip .date-chip'));
      await until(() => doc.querySelector('#slots-region .slot'), 'the slots loaded');
      click(doc.querySelector(`#slots-region .slot[data-slot="${SLOT}"]`));
      await until(() => visible('step-3'), 'step 3');
      set('f-first', 'Pat'); set('f-last', 'Visitor'); set('f-phone', '313-555-0199');
      click(doc.getElementById('book-btn'));
      await until(() => visible('thankyou'), 'the thank-you');
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
describe('public/book.html — one visit report per page load', () => {
  test('a plain address: ONE POST to the view\'s visit path, after the config, with an empty report', async () => {
    const p = open();
    await p.booted();
    await settle();
    expect(p.visits()).toHaveLength(1);
    const v = p.visits()[0];
    expect(v.url).toBe('/api/book/mediate/visit');
    expect(v.body).toEqual({});
    expect(v.init.method).toBe('POST');
    expect(v.init.keepalive).toBe(true);
    expect(v.init.headers['Content-Type']).toBe('application/json');
    expect(Object.keys(v.init).sort()).toEqual(['body', 'headers', 'keepalive', 'method']);
    // after the config: the config is the first request, the visit comes later
    const order = p.asked.map((r) => r.method + ' ' + r.url.split('?')[0]);
    expect(order[0]).toBe('GET /api/book/mediate/config');
    expect(order.indexOf('POST /api/book/mediate/visit')).toBeGreaterThan(0);
    expect(p.errors).toEqual([]);
  });

  test('every value it may send, from the page\'s own address and referrer — and nothing else of them', async () => {
    const p = open({
      url: `https://book.example.test/book/mediate?c=${TOKEN}&src=Site-A&utm_source=Google&utm_medium=cpc&utm_campaign=Spring%20Sale&utm_term=lawyer&utm_content=ad1&gclid=${CLICK}&other=PRIVATE#frag`,
      referrer: 'https://www.partner.test/some/path?q=SEARCHED#x',
    });
    await p.booted();
    await settle();
    expect(p.visits()).toHaveLength(1);
    const v = p.visits()[0];
    expect(v.body).toEqual({ src: 'Site-A', utm_source: 'Google', utm_medium: 'cpc', utm_campaign: 'Spring Sale', ad: 'google', ref: 'www.partner.test' });
    expect(v.url).toBe('/api/book/mediate/visit');                 // no query on the report's own address either
    for (const secret of [TOKEN, CLICK, 'PRIVATE', 'SEARCHED', 'some/path', 'lawyer', 'ad1', 'frag', 'book.example.test', 'https://', '?', 'gclid']) {
      expect([secret, v.text.includes(secret)]).toEqual([secret, false]);
    }
    expect(JSON.stringify(v.init.headers)).not.toContain(TOKEN);
  });

  test('the keys are a fixed list: whatever the address carries, a report holds no key outside it', async () => {
    const ALLOWED = ['ad', 'ref', 'src', 'utm_campaign', 'utm_medium', 'utm_source'];
    const p = open({
      url: `https://book.example.test/book/mediate?c=${TOKEN}&ct=${TOKEN}&kind=page&slug=x&target_id=9&host=h&token=t&v=1&ref=evil.test&ad=bing&email=a%40b.test&phone=3135550100&fbclid=${CLICK}&utm_id=7`,
      referrer: 'https://l.facebook.com/l.php?u=x',
    });
    await p.booted();
    await settle();
    const body = p.visits()[0].body;
    for (const k of Object.keys(body)) expect([k, ALLOWED.includes(k)]).toEqual([k, true]);
    // ?ref= and ?ad= of the address are not the report's ref and ad: those come from the referrer and the click ids
    expect(body).toEqual({ ad: 'facebook', ref: 'l.facebook.com' });
  });

  test('the ad flag: gclid is google, fbclid is facebook, both is google, neither is no flag — an empty id still counts', async () => {
    for (const [query, want] of [['gclid=' + CLICK, 'google'], ['fbclid=' + CLICK, 'facebook'], [`fbclid=${CLICK}&gclid=${CLICK}`, 'google'], ['gclid=', 'google'], ['utm_source=x', undefined], ['GCLID=' + CLICK, undefined]]) {
      const p = open({ url: 'https://book.example.test/book/mediate?' + query });
      await p.booted();
      await settle();
      expect([query, p.visits()[0].body.ad]).toEqual([query, want]);
      expect(p.visits()[0].text).not.toContain(CLICK);
    }
  });

  test('the tag is the one the page already resolved: the address\'s own, else the pinned address\'s default', async () => {
    const pinned = RAW.replace('<head>', '<head>\n<meta name="yc-book-slug" content="mediate">\n<meta name="yc-book-src" content="pinned-tag">');
    expect(pinned).not.toBe(RAW);
    const a = open({ url: 'https://acme.example.test/booknow', html: pinned });
    await a.booted(); await settle();
    expect(a.visits()).toHaveLength(1);
    expect(a.visits()[0].url).toBe('/api/book/mediate/visit');     // the view, not the path
    expect(a.visits()[0].body).toEqual({ src: 'pinned-tag' });
    const b = open({ url: 'https://acme.example.test/booknow?src=from-url', html: pinned });
    await b.booted(); await settle();
    expect(b.visits()[0].body).toEqual({ src: 'from-url' });
  });

  test('no referrer: no ref is sent; a referrer on another scheme has no host name and sends none', async () => {
    const a = open();
    await a.booted(); await settle();
    expect('ref' in a.visits()[0].body).toBe(false);
    const b = open({ referrer: 'https://Partner.Example.test:8443/x' });
    await b.booted(); await settle();
    expect(b.visits()[0].body).toEqual({ ref: 'partner.example.test' });      // the host name: no port, no path
  });

  test('a value longer than 300 characters is not sent at all', async () => {
    const p = open({ url: `https://book.example.test/book/mediate?utm_source=${'a'.repeat(301)}&utm_medium=${'b'.repeat(300)}&src=${'c'.repeat(301)}` });
    await p.booted(); await settle();
    expect(p.visits()[0].body).toEqual({ utm_medium: 'b'.repeat(300) });
  });

  test('one report however long the visitor stays: stepping through the page and booking send no second one', async () => {
    const p = open({ url: 'https://book.example.test/book/mediate?utm_source=x' });
    await p.booted();
    await p.book();
    await settle();
    expect(p.visits()).toHaveLength(1);
    expect(p.bookings()).toHaveLength(1);
  });

  test('the booking POST carries of the visit only the answer\'s token (leads L3c)', async () => {
    const p = open({ url: `https://book.example.test/book/mediate?utm_source=x&gclid=${CLICK}&src=site-a` });
    await p.booted();
    await p.book();
    const post = p.bookings()[0];
    expect(post.url).toBe('/api/book/mediate');
    expect(Object.keys(post.body).sort()).toEqual(['first', 'last', 'phone', 'sig', 'src', 'start', 'ts', 'visit', 'website']);
    expect(post.body.visit).toBe(VISIT_TOKEN);
    expect(post.text.split(VISIT_TOKEN)).toHaveLength(2);
    expect(post.text).not.toContain(CLICK);
    expect(post.init.keepalive).toBeUndefined();
  });

  test('a page whose config did not load reports nothing', async () => {
    for (const config of [{ status: 404, body: { status: 'error', code: 'not_found' } }, { status: 429, body: {} }, { status: 200, body: { ...CFG, firm_tz: 'Not/AZone' } }]) {
      const p = open({ config });
      await until(() => p.visible('state-unavailable'), 'the dead-link state');
      await settle();
      expect(p.visible('main')).toBe(false);
      expect(p.visits()).toHaveLength(0);
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('a report that fails changes nothing', () => {
  test.each([
    ['a rejected fetch', 'reject'],
    ['a fetch that throws', 'throw'],
    ['an answer that never comes', 'never'],
    ['an answer that is not JSON', 'notjson'],
    ['a 500', { status: 500, body: { error: 'x' } }],
    ['a 429', { status: 429, body: {} }],
    ['a 404 page', { status: 404, body: null }],
    ['an answer with no token', { status: 200, body: {} }],
    ['an answer whose token is not text', { status: 200, body: { v: ['x'] } }],
  ])('%s: the page boots, shows no error and books', async (_name, visit) => {
    const p = open({ visit });
    await p.booted();
    await settle();
    expect(p.visits()).toHaveLength(1);
    expect(p.err()).toBeNull();
    expect(p.visible('main')).toBe(true);
    expect(p.doc.getElementById('state-unavailable').classList.contains('hidden')).toBe(true);
    await p.book();
    expect(p.bookings()).toHaveLength(1);
    expect(p.visible('thankyou')).toBe(true);
    await settle();
    expect(p.errors).toEqual([]);
  });

  test('the page does not wait for the report: with the answer never coming, the date strip is already there', async () => {
    const p = open({ visit: 'never' });
    await p.booted();
    expect(p.doc.querySelector('#date-strip .date-chip')).not.toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('where the answer is kept', () => {
  test('nothing is written to a cookie or to browser storage, before or after a booking', async () => {
    const p = open({ url: `https://book.example.test/book/mediate?c=${TOKEN}&utm_source=x` });
    await p.booted();
    await settle();
    await p.book();
    const w = p.dom.window;
    expect(w.document.cookie).toBe('');
    expect(w.localStorage.length).toBe(0);
    expect(w.sessionStorage.length).toBe(0);
  });

  test('the page\'s script names no cookie and no storage, and sends the report with fetch alone', () => {
    const script = RAW.slice(RAW.lastIndexOf('<script>'));
    expect(script).not.toMatch(/document\.cookie|localStorage|sessionStorage|indexedDB|sendBeacon/);
    // the visit path is built in ONE place, and the token variable is assigned in one
    expect(script.match(/\/visit'/g)).toHaveLength(1);
    expect(script.match(/visitToken = /g)).toHaveLength(2);         // its declaration, and the answer
    expect(script.match(/reportVisit\(\)/g)).toHaveLength(2);       // its definition, and boot
  });

  test('the reader of the address is a fixed list of names: it never reads `c`, the whole query or the page\'s address', () => {
    const start = RAW.indexOf('function visitValues()');
    const end = RAW.indexOf('function reportVisit()');
    expect(start).toBeGreaterThan(0);
    const body = RAW.slice(start, end);
    const read = [...body.matchAll(/qs\.(?:get|has)\('([^']+)'\)/g)].map((m) => m[1]).sort();
    expect(read).toEqual(['ad', 'fbclid', 'gclid', 'utm_campaign', 'utm_medium', 'utm_source']);   // `ad`: the word a landing page's link carries (leads L3d)
    expect(body).not.toMatch(/location|\btoken\b|qs\.toString|qs\.entries|qs\.forEach|for \(|\.href|\.search/);
    expect(body.match(/document\.referrer/g)).toHaveLength(2);
    expect(body).toContain("new URL(document.referrer).hostname");
  });
});
