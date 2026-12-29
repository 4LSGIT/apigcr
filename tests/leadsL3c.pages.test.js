// tests/leadsL3c.pages.test.js
//
/**
 * Leads L3c — the three pages, each run whole in jsdom from its own markup and
 * inline script.
 *
 * public/book.html            the booking POST carries `visit` — the token the
 *   visit report answered — only when the page holds a non-empty string. A
 *   report that failed, never answered, or answered something that is not a
 *   token leaves the payload exactly what it was; the booking is made either
 *   way.
 * public/apptform2.html       the read-only "Came from" line: built from
 *   appts.appt_attribution, written as TEXT (every value came from a visitor's
 *   address), hidden for an appointment with none.
 * public/bookingviewsmanager.html   the Sources dialog's headings are the
 *   page's own words: the rule that lets a visitor's value break anywhere no
 *   longer applies to a heading. Pinned on source here — jsdom applies no CSS;
 *   the layout itself was measured in headless Chromium at 320 (leads L3c
 *   report) and is the six-width survey's.
 *
 * The hostile strings are the two of tests/headerEscape.test.js.
 * Mutation-checked by jest's exit code (leads L3c report).
 *
 * Run:  npx jest tests/leadsL3c.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const RAW = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const VISIT_TOKEN = 'BBBBBBBBBBBBBBBBBBBBBB';        // a placeholder of the token's length, all upper case — not a real one

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
/** Wait (bounded) until pred() holds. */
async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error('never happened: ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ═════════════════════════════════════════════════════════════════════════════
describe('public/book.html — the booking carries the visit\'s token', () => {
  const DAY = '2026-07-07';
  const SLOT = DAY + ' 14:30';
  const CFG = {
    title: 'Book', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, favicon_url: null, footer_html: null,
    platform: 'telephone', appt_type: 'Consult', appt_length: 30, identity_mode: 'public', collect_note: false,
    horizon_days: 30, bookable_dates: [DAY], page_expired: false, providers: null, ts: 1, sig: 'x', firm_tz: 'America/Detroit',
  };
  const BASE_KEYS = ['first', 'last', 'phone', 'sig', 'start', 'ts', 'website'];

  /**
   * Boot the page, book, and return the booking POST. `visit` is how the
   * visit route answers: { status, body } | 'reject' | 'never' | 'notjson'.
   */
  async function book(visit, { waitForToken = true } = {}) {
    const asked = [];
    const routes = {
      'GET /api/book/mediate/config': { status: 200, body: CFG },
      'GET /api/book/mediate/slots': { status: 200, body: { success: true, slots: [SLOT] } },
      'GET /api/book/mediate/contact': { status: 404, body: {} },
      'POST /api/book/mediate': { status: 200, body: { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null } },
    };
    let visitAnswered = false;
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => errors.push(String(e && e.message)));
    const dom = new JSDOM(RAW('book.html'), {
      url: 'https://book.example.test/book/mediate', runScripts: 'dangerously', virtualConsole: vc,
      beforeParse(w) {
        w.eval('(() => { const R = Date, T = R.parse("2026-07-02T16:00:00.000Z"); globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();');
        w.scrollTo = () => {};
        w.addEventListener('error', (e) => errors.push(String(e.message)));
        w.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + String(e.reason)));
        w.fetch = (p, init = {}) => {
          const method = (init.method || 'GET').toUpperCase();
          const key = method + ' ' + String(p).split('?')[0];
          asked.push({ key, text: init.body == null ? null : String(init.body), body: init.body ? JSON.parse(init.body) : null });
          if (key === 'POST /api/book/mediate/visit') {
            if (visit === 'reject') return Promise.reject(new Error('network down'));
            if (visit === 'never') return new Promise(() => {});
            if (visit === 'notjson') return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token <')) });
            return Promise.resolve({ ok: visit.status < 400, status: visit.status, json: () => { visitAnswered = true; return Promise.resolve(visit.body); } });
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
    await until(() => visible('main'), 'the page booted');
    await until(() => asked.some((r) => r.key === 'POST /api/book/mediate/visit'), 'the visit was reported');
    if (waitForToken && typeof visit === 'object') await until(() => visitAnswered, 'the visit report was answered');
    await flush();
    click(doc.querySelector('#date-strip .date-chip'));
    await until(() => doc.querySelector('#slots-region .slot'), 'the slots loaded');
    click(doc.querySelector(`#slots-region .slot[data-slot="${SLOT}"]`));
    await until(() => visible('step-3'), 'step 3');
    set('f-first', 'Pat'); set('f-last', 'Visitor'); set('f-phone', '313-555-0199');
    click(doc.getElementById('book-btn'));
    await until(() => visible('thankyou'), 'the thank-you');
    const posts = asked.filter((r) => r.key === 'POST /api/book/mediate');
    expect(posts).toHaveLength(1);
    expect(errors).toEqual([]);
    return posts[0];
  }

  test('a reported visit: the POST carries its token as `visit`, once, beside the payload it always had', async () => {
    const post = await book({ status: 200, body: { v: VISIT_TOKEN } });
    expect(Object.keys(post.body).sort()).toEqual([...BASE_KEYS, 'visit'].sort());
    expect(post.body.visit).toBe(VISIT_TOKEN);
    expect(post.text.split(VISIT_TOKEN)).toHaveLength(2);
    expect(post.body).toMatchObject({ first: 'Pat', last: 'Visitor', start: SLOT, ts: 1, sig: 'x', website: '' });
  });

  test('no token held — the report failed, never answered, or answered no token: no `visit` key at all, and the booking is made', async () => {
    const kinds = [
      ['reject', 'reject'], ['never', 'never'], ['notjson', 'notjson'],
      ['an empty token', { status: 200, body: { v: '' } }],
      ['no token', { status: 200, body: {} }],
      ['null', { status: 200, body: null }],
      ['a number', { status: 200, body: { v: 12345 } }],
      ['a list', { status: 200, body: { v: [VISIT_TOKEN] } }],
      ['an object', { status: 200, body: { v: { v: VISIT_TOKEN } } }],
      ['true', { status: 200, body: { v: true } }],
      ['a text too long to be a token', { status: 200, body: { v: 'C'.repeat(41) } }],
    ];
    for (const [name, visit] of kinds) {
      const post = await book(visit);
      expect([name, Object.keys(post.body).sort()]).toEqual([name, BASE_KEYS]);
      expect([name, 'visit' in post.body]).toEqual([name, false]);
    }
    expect(kinds).toHaveLength(11);
  });

  test('the source: `visit` is set in one place, behind a typeof-string and non-empty check', () => {
    const html = RAW('book.html');
    expect(html.split('payload.visit').length).toBe(2);
    expect(html).toContain("if (typeof visitToken === 'string' && visitToken) payload.visit = visitToken;");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/apptform2.html — the read-only "Came from" line', () => {
  const APPT = (attribution) => ({
    appt_id: 5, appt_status: 'Scheduled', appt_client_id: 77, contact_name: 'Pat Visitor', contact_phone: '3135550100', contact_email: 'pat@example.test',
    appt_type: 'Consult', type_key: 'iss', appt_platform: 'telephone', appt_date: '2026-07-07T14:30:00.000Z', appt_length: 30, appt_with: 1, user_name: 'Sam',
    appt_case_id: '', appt_note: '', ...(attribution === undefined ? {} : { appt_attribution: attribution }),
  });
  const FULL = {
    v: 1, visit_id: 48211, visited_at: '2026-12-29T15:04:05Z', host: 'book.example.test',
    src: 'radio-spring', utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'spring-2026', ref_host: 'news.example.test', ad: 'google',
  };
  const NONE = { v: 1, visit_id: 1, visited_at: '2026-12-29T15:04:05Z', host: null, src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null };

  async function boot(appt) {
    let current = appt;
    const own = (name) => '<script>' + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8') + '</script>';
    const html = RAW('apptform2.html')
      .replace('<script src="/js/ycPager.js"></script>', () => own('ycPager.js'))
      .replace('<script src="/js/yc-frame-fit.js"></script>', () => own('yc-frame-fit.js'))
      .replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
    const dom = new JSDOM(html, {
      runScripts: 'dangerously', url: 'https://app.test/apptform2.html?apptID=5', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.Swal = { mixin: () => ({ fire: () => {} }), fire: async () => ({}) };
        window.apiSend = async (p) => { if (p === '/api/appts/5') return { data: JSON.parse(JSON.stringify(current)) }; throw new Error('unscripted: ' + p); };
        window.addFile = () => {};
      },
    });
    const w = dom.window;
    OPEN.push(w);
    await until(() => w.document.getElementById('apptView').style.display === 'block', 'the appointment rendered');
    await flush();
    const doc = w.document;
    // the whole render ran: a throw part-way leaves the form up without its actions, or swaps in the picker
    const state = [doc.getElementById('apptView').style.display, doc.getElementById('pickerView').style.display, doc.getElementById('statusBadge').textContent];
    if (state.join('|') !== 'block|none|Scheduled' || !doc.getElementById('actionBar').childNodes.length) throw new Error('the appointment did not render whole: ' + state.join('|'));
    return {
      w, doc,
      shown: () => doc.getElementById('cameFromSection').style.display,
      line: () => doc.getElementById('cameFromLine').textContent,
      reload: async (next) => { current = next; await w.loadAppt(); },
    };
  }

  test('every part, in order: the tag, the three utm values, the referring site, the ad click, the host', async () => {
    const t = await boot(APPT(FULL));
    expect(t.shown()).toBe('block');
    expect(t.doc.getElementById('cameFromSection').querySelector('.appt-section-title').textContent).toBe('Came from');
    expect(t.line()).toBe('tag radio-spring \u00b7 utm newsletter / email / spring-2026 \u00b7 from news.example.test \u00b7 Google ad click \u00b7 on book.example.test');
  });

  test('each part alone, a missing utm value as a dash, the other ad word, an ad word the page does not know', async () => {
    const cases = [
      [{ ...NONE, src: 'site-a' }, 'tag site-a'],
      [{ ...NONE, utm_source: 'google' }, 'utm google / \u2014 / \u2014'],
      [{ ...NONE, utm_medium: 'cpc' }, 'utm \u2014 / cpc / \u2014'],
      [{ ...NONE, utm_campaign: 'spring' }, 'utm \u2014 / \u2014 / spring'],
      [{ ...NONE, ref_host: 'news.example.test' }, 'from news.example.test'],
      [{ ...NONE, ad: 'google' }, 'Google ad click'],
      [{ ...NONE, ad: 'facebook' }, 'Facebook ad click'],
      [{ ...NONE, ad: 'other-net' }, 'ad click (other-net)'],
      [{ ...NONE, host: 'book.example.test' }, 'a direct visit (no tag, campaign, referring site or ad click) \u00b7 on book.example.test'],
      [NONE, 'a direct visit (no tag, campaign, referring site or ad click)'],
      [{}, 'a direct visit (no tag, campaign, referring site or ad click)'],
    ];
    for (const [attr, want] of cases) {
      const t = await boot(APPT(attr));
      expect([JSON.stringify(attr), t.shown(), t.line()]).toEqual([JSON.stringify(attr), 'block', want]);
    }
    expect(cases).toHaveLength(11);
  });

  test('no attribution — no column, NULL, anything that is not an object: the section stays hidden and holds no text', async () => {
    const kinds = [undefined, null, 'not json', '', 5, 0, true, ['x'], [FULL], 'null', '[1]', '7'];
    for (const attr of kinds) {
      const t = await boot(APPT(attr));
      expect([JSON.stringify(attr), t.shown(), t.line()]).toEqual([JSON.stringify(attr), 'none', '']);
    }
    expect(kinds).toHaveLength(12);
  });

  test('an attribution read as JSON text is the same line', async () => {
    const t = await boot(APPT(JSON.stringify(FULL)));
    expect(t.line()).toBe('tag radio-spring \u00b7 utm newsletter / email / spring-2026 \u00b7 from news.example.test \u00b7 Google ad click \u00b7 on book.example.test');
  });

  test('a value that is not text is not shown: a number, a list, an object, true', async () => {
    const t = await boot(APPT({ ...NONE, src: 7, utm_source: ['x'], utm_medium: { a: 1 }, utm_campaign: true, ref_host: 0, ad: { toString: null }, host: ['h'] }));
    expect([t.shown(), t.line()]).toEqual(['block', 'a direct visit (no tag, campaign, referring site or ad click)']);
  });

  test('a visitor\'s values are text: markup in any of them makes no element and runs nothing', async () => {
    const t = await boot(APPT({ v: 1, visit_id: 1, src: IMG, utm_source: SCRIPT, utm_medium: IMG, utm_campaign: SCRIPT, ref_host: IMG, ad: SCRIPT, host: IMG }));
    expect(t.line()).toBe(`tag ${IMG} \u00b7 utm ${SCRIPT} / ${IMG} / ${SCRIPT} \u00b7 from ${IMG} \u00b7 ad click (${SCRIPT}) \u00b7 on ${IMG}`);
    expect(t.doc.getElementById('cameFromSection').querySelectorAll('*').length).toBe(2);   // the title and the line, nothing made inside
    expect(t.doc.querySelectorAll('img').length).toBe(0);
    expect(t.w.__pwned).toBeUndefined();
  });

  test('a reload repaints it: a line that is gone is not left on screen', async () => {
    const t = await boot(APPT(FULL));
    expect(t.shown()).toBe('block');
    await t.reload(APPT(null));
    expect([t.shown(), t.line()]).toEqual(['none', '']);
    await t.reload(APPT({ ...NONE, src: 'site-b' }));
    expect([t.shown(), t.line()]).toEqual(['block', 'tag site-b']);
  });

  test('the markup: after the intake answers and before Notes, hidden until filled, filled without innerHTML, nothing to edit', () => {
    const html = RAW('apptform2.html');
    const at = html.indexOf('id="cameFromSection"');
    expect(at).toBeGreaterThan(html.indexOf('id="intakeSection"'));
    expect(at).toBeLessThan(html.indexOf('id="apptNotesFrame"'));
    expect(html).toContain('<div class="appt-section" id="cameFromSection" style="display:none;">');
    const fn = html.slice(html.indexOf('function cameFromParts('), html.indexOf('function renderCase()'));
    expect(fn.length).toBeGreaterThan(500);
    expect(fn).toContain('function renderCameFrom()');
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
    const block = html.slice(at, html.indexOf('</div>\n', html.indexOf('id="cameFromLine"')));
    expect(block).not.toMatch(/<input|<select|<textarea|<button|contenteditable/);
  });

  test('the survey fixture: appointment 7000 carries an attribution with the longest values the columns hold', () => {
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'mobile-survey', 'fixtures', 'api', 'appts', '7000.json'), 'utf8'));
    const a = fx.data.appt_attribution;
    expect(Object.keys(a).sort()).toEqual(['ad', 'host', 'ref_host', 'src', 'utm_campaign', 'utm_medium', 'utm_source', 'v', 'visit_id', 'visited_at']);
    expect([a.host.length, a.ref_host.length, a.utm_source.length, a.utm_medium.length, a.utm_campaign.length]).toEqual([253, 253, 64, 64, 64]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/bookingviewsmanager.html — the Sources dialog\'s headings', () => {
  const html = RAW('bookingviewsmanager.html');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  test('a value still breaks anywhere; a heading breaks at a space or not at all, and a number\'s heading never', () => {
    // the cells: unchanged — a 253-character host name must not widen the dialog
    expect(css).toMatch(/\.st-table th, \.st-table td \{[^}]*overflow-wrap: anywhere; word-break: break-word;[^}]*\}/);
    // the headings: declared AFTER that rule with the same specificity, so they win
    const cells = css.indexOf('.st-table th, .st-table td {');
    const heads = css.indexOf('.st-table th { overflow-wrap: normal; word-break: normal; }');
    const nums = css.indexOf('.st-table th.n { white-space: nowrap; }');
    expect(cells).toBeGreaterThan(-1);
    expect(heads).toBeGreaterThan(cells);
    expect(nums).toBeGreaterThan(cells);
    expect(css.split('.st-table th { overflow-wrap: normal; word-break: normal; }').length).toBe(2);
    expect(css).toMatch(/\.st-table \{[^}]*table-layout: fixed;[^}]*\}/);
  });

  test('the headings are made as th.n for every column after the first', () => {
    expect(html).toContain("heads.forEach((h, i) => tr.appendChild(node('th', i ? 'n' : '', h)));");
    expect(html).toContain("statsTable(['Source tag (?src=)', 'Visits', 'Booked', 'Share'])");
  });
});
