// tests/leadsL2b.pages.test.js
//
/**
 * Leads L2b — the three pages, each run whole in jsdom from its own markup and
 * inline script, driven on the rendered controls only.
 *
 * public/book.html            the view's text-message consent (cfg.sms_consent)
 *   directly above the Book button: a notice, or a real checkbox labelled by
 *   the wording. Without the tick the page says so in its own error box and
 *   posts nothing; with it the POST carries sms_consent: true. After a booking
 *   the server may say texts are off for the number: the booked screen shows
 *   one line of text, and a full page shows a Continue link in place of
 *   leaving by itself.
 * public/bookingviewsmanager.html   the "Text message consent" card: the mode,
 *   the wording, its counter, the two mistakes said before the save.
 * public/apptform2.html       the consent line of "Intake answers", as text.
 *
 * The wording is the firm's, and text everywhere: the hostile strings are the
 * two of tests/headerEscape.test.js. jsdom applies no CSS — nothing here is a
 * claim about how 600 characters wrap at 320px (the six-width survey is).
 *
 * Run:  npx jest tests/leadsL2b.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const RAW = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const BARE = (name) => RAW(name).replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const WORDING = 'By booking you agree to get appointment texts at the number you gave.\nReply STOP to end them.';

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
// Lift `function name(…) { … }` by brace matching.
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

// ═════════════════════════════════════════════════════════════════════════════
describe('public/book.html — the view\'s text-message consent', () => {
  const DAY = '2026-07-07';
  const SLOT = DAY + ' 14:30';
  const CFG = {
    title: 'Book', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, favicon_url: null, footer_html: null,
    platform: 'telephone', appt_type: 'Consult', appt_length: 30, identity_mode: 'public', collect_note: false,
    horizon_days: 30, bookable_dates: [DAY], page_expired: false, providers: null, ts: 1, sig: 'x', firm_tz: 'America/Detroit',
  };
  const BOOKED = { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null };

  /** Boot on a pinned clock, pick the day and the slot, stand on step 3. `consent` undefined = the key is absent. */
  async function toStep3(consent, { post = { status: 200, body: BOOKED } } = {}) {
    const asked = [];
    const cfg = consent === undefined ? CFG : { ...CFG, sms_consent: consent };
    const routes = {
      'GET /api/book/mediate/config': { status: 200, body: cfg },
      'GET /api/book/mediate/slots': { status: 200, body: { success: true, slots: [SLOT] } },
      'GET /api/book/mediate/contact': { status: 404, body: {} },
      'POST /api/book/mediate': post,
    };
    const dom = new JSDOM(RAW('book.html'), {
      url: 'https://book.example.test/book/mediate', runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.eval('(() => { const R = Date, T = R.parse("2026-07-02T16:00:00.000Z"); globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();');
        w.scrollTo = () => {};
        w.fetch = (p, init = {}) => {
          const method = (init.method || 'GET').toUpperCase();
          const key = method + ' ' + String(p).split('?')[0];
          asked.push({ method, url: String(p), body: init.body ? JSON.parse(init.body) : null });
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
    await until(() => visible('main'), 'the page booted');
    click(doc.querySelector('#date-strip .date-chip'));
    await until(() => doc.querySelector('#slots-region .slot'), 'the slots loaded');
    click(doc.querySelector(`#slots-region .slot[data-slot="${SLOT}"]`));
    await until(() => visible('step-3'), 'step 3');
    const set = (id, v) => { const el = doc.getElementById(id); el.value = v; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    return {
      dom, doc, asked, visible, click, set,
      identity: () => { set('f-first', 'Pat'); set('f-last', 'Visitor'); set('f-phone', '313-555-0199'); },
      book: () => click(doc.getElementById('book-btn')),
      posts: () => asked.filter((r) => r.method === 'POST' && !/\/visit$/.test(r.url)),   // the bookings; the page's visit report (leads L3a) is its own POST
      err: () => (doc.getElementById('err-msg').classList.contains('show') ? doc.getElementById('err-msg').textContent : null),
      box: () => doc.getElementById('sms-consent'),
      tick: () => doc.getElementById('f-sms-consent'),
    };
  }

  test('a notice: the wording directly above the Book button, no checkbox, and the POST carries no sms_consent', async () => {
    const p = await toStep3({ mode: 'notice', text: WORDING });
    expect(p.visible('sms-consent')).toBe(true);
    expect(p.box().nextElementSibling.id).toBe('book-btn');
    expect(p.box().textContent).toBe(WORDING);
    expect(p.box().querySelectorAll('input').length).toBe(0);
    expect([...p.box().children].map((x) => [x.tagName, x.className])).toEqual([['SPAN', 'consent-text']]);
    p.identity();
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(Object.keys(p.posts()[0].body).sort()).toEqual(['first', 'last', 'phone', 'sig', 'start', 'ts', 'website']);
  });

  test('a required checkbox: a real, unticked checkbox inside the label that carries the wording, directly above Book', async () => {
    const p = await toStep3({ mode: 'required', text: WORDING });
    expect(p.visible('sms-consent')).toBe(true);
    expect(p.box().nextElementSibling.id).toBe('book-btn');
    const label = p.box().querySelector('label.consent-row');
    expect(label.htmlFor).toBe('f-sms-consent');
    expect([p.tick().type, p.tick().checked, p.tick().parentElement === label]).toEqual(['checkbox', false, true]);
    expect(label.querySelector('.consent-text').textContent).toBe(WORDING);
    expect(p.box().querySelectorAll('input').length).toBe(1);
    // a click on the wording ticks the box: the label is the control's own
    p.click(label.querySelector('.consent-text'));
    expect(p.tick().checked).toBe(true);
  });

  test('without the tick: said in the page\'s own error box (no alert), nothing posted; with it the POST carries sms_consent: true', async () => {
    const p = await toStep3({ mode: 'required', text: WORDING });
    p.dom.window.alert = () => { throw new Error('alert() used'); };
    p.identity();
    p.book();
    await flush();
    expect(p.err()).toBe('Please tick the box above the Book button to continue.');
    expect(p.posts()).toEqual([]);
    expect([p.visible('thankyou'), p.visible('main'), p.doc.getElementById('book-btn').disabled]).toEqual([false, true, false]);
    p.click(p.tick());
    expect(p.tick().checked).toBe(true);
    p.book();
    await until(() => p.visible('thankyou'), 'the thank-you');
    expect(p.posts()).toHaveLength(1);
    expect(p.posts()[0].body.sms_consent).toBe(true);
    expect(p.posts()[0].body).toMatchObject({ start: SLOT, first: 'Pat', last: 'Visitor' });
  });

  test('ticked and then unticked is not a tick', async () => {
    const p = await toStep3({ mode: 'required', text: WORDING });
    p.identity();
    p.click(p.tick());
    p.click(p.tick());
    expect(p.tick().checked).toBe(false);
    p.book();
    await flush();
    expect([p.err(), p.posts()]).toEqual(['Please tick the box above the Book button to continue.', []]);
  });

  test('no consent — null, an absent key (an older backend), a shape the page does not know: nothing shown, nothing sent, the booking goes through', async () => {
    for (const c of [undefined, null, 'required', [], { mode: 'optional', text: 'x' }, { mode: 'required', text: '' }, { mode: 'required' }, { mode: 'notice', text: 5 }]) {
      const p = await toStep3(c);
      expect([JSON.stringify(c), p.visible('sms-consent'), p.box().childNodes.length]).toEqual([JSON.stringify(c), false, 0]);
      p.identity();
      p.book();
      await until(() => p.visible('thankyou'), 'the thank-you');
      expect([JSON.stringify(c), 'sms_consent' in p.posts()[0].body]).toEqual([JSON.stringify(c), false]);
    }
  });

  test('the wording is text in both modes: markup in it makes no element and runs nothing', async () => {
    for (const mode of ['notice', 'required']) {
      for (const text of [IMG, SCRIPT, IMG + '\n' + SCRIPT]) {
        const p = await toStep3({ mode, text });
        expect(p.box().querySelector('.consent-text').textContent).toBe(text);
        expect(p.box().querySelectorAll('img, script, a').length).toBe(0);
        expect(p.box().querySelectorAll('*').length).toBe(mode === 'required' ? 3 : 1);   // label + input + span | span
        expect(p.dom.window.__pwned).toBeUndefined();
      }
    }
  });

  test('the server\'s two refusals are said in plain words, and the form stays', async () => {
    for (const [code, mode, words] of [
      ['consent_required', 'required', 'Please tick the box above the Book button to continue.'],
      ['invalid_consent', 'required', 'This form has changed \u2014 please reload the page and try again.'],
      // a page loaded before the view began requiring the tick has no box to tick: reload, not "tick the box"
      ['consent_required', null, 'This form has changed \u2014 please reload the page and try again.'],
      ['consent_required', 'notice', 'This form has changed \u2014 please reload the page and try again.'],
    ]) {
      const p = await toStep3(mode ? { mode, text: WORDING } : null, { post: { status: 400, body: { status: 'error', code } } });
      p.identity();
      if (mode === 'required') p.click(p.tick());
      p.book();
      await until(() => p.err() !== null, 'the error');
      expect([code, mode, p.err(), p.visible('thankyou'), p.visible('main')]).toEqual([code, mode, words, false, true]);
      expect(p.doc.getElementById('book-btn').disabled).toBe(false);
    }
  });

  describe('the booked screen when text messages are off for the number', () => {
    const LINE = 'Text messages to the phone number for this appointment are turned off, so you will not get reminders by text. To turn appointment reminders by text back on, text START to (248) 555-0100.';

    test('texts_off: true → one line on the booked screen, the server\'s sentence, as text', async () => {
      const p = await toStep3(null, { post: { status: 200, body: { ...BOOKED, texts_off: true, texts_off_line: LINE } } });
      p.identity();
      p.book();
      await until(() => p.visible('thankyou'), 'the thank-you');
      const notes = p.doc.querySelectorAll('#thankyou .texts-off');
      expect(notes.length).toBe(1);
      expect([notes[0].id, notes[0].textContent, notes[0].children.length]).toEqual(['texts-off', LINE, 0]);
    });

    test('a hostile sentence is text all the same', async () => {
      for (const line of [IMG, SCRIPT]) {
        const p = await toStep3(null, { post: { status: 200, body: { ...BOOKED, texts_off: true, texts_off_line: line } } });
        p.identity();
        p.book();
        await until(() => p.visible('thankyou'), 'the thank-you');
        expect(p.doc.getElementById('texts-off').textContent).toBe(line);
        expect(p.doc.getElementById('texts-off').querySelectorAll('*').length).toBe(0);
        expect(p.dom.window.__pwned).toBeUndefined();
      }
    });

    test('no sentence from the server → the page\'s own, naming no number', async () => {
      for (const line of [undefined, '', 5, { a: 1 }]) {
        const p = await toStep3(null, { post: { status: 200, body: { ...BOOKED, texts_off: true, texts_off_line: line } } });
        p.identity();
        p.book();
        await until(() => p.visible('thankyou'), 'the thank-you');
        expect(p.doc.getElementById('texts-off').textContent).toBe('Text messages to the phone number for this appointment are turned off, so you will not get reminders by text. To turn them back on, text START to our office number.');
      }
    });

    test('only the boolean true shows it: absent, false, 1, "true" and a sentence alone show nothing', async () => {
      for (const extra of [{}, { texts_off: false, texts_off_line: LINE }, { texts_off: 1, texts_off_line: LINE }, { texts_off: 'true' }, { texts_off_line: LINE }]) {
        const p = await toStep3(null, { post: { status: 200, body: { ...BOOKED, ...extra } } });
        p.identity();
        p.book();
        await until(() => p.visible('thankyou'), 'the thank-you');
        expect([JSON.stringify(extra), p.doc.querySelectorAll('.texts-off').length]).toEqual([JSON.stringify(extra), 0]);
      }
    });

    test('a full page with a redirect: with the line it stays and offers a Continue link to the same https address; without, no link', async () => {
      const URL_ = 'https://firm.example.com/thanks';
      const p = await toStep3(null, { post: { status: 200, body: { ...BOOKED, redirect_url: URL_, texts_off: true, texts_off_line: LINE } } });
      p.identity();
      p.book();
      await until(() => p.visible('thankyou'), 'the thank-you');
      const links = p.doc.querySelectorAll('#thankyou #continue-row a.cal-btn');
      expect(links.length).toBe(1);
      expect([links[0].textContent, links[0].href]).toEqual(['Continue', URL_]);
      // the line comes before the link
      expect(p.doc.getElementById('texts-off').compareDocumentPosition(p.doc.getElementById('continue-row')) & 4).toBe(4);

      const q = await toStep3(null, { post: { status: 200, body: { ...BOOKED, redirect_url: URL_ } } });
      q.identity();
      q.book();
      await until(() => q.visible('thankyou'), 'the thank-you');
      expect(q.doc.getElementById('continue-row')).toBeNull();

      // the line with no redirect, or one that is not https: no link either
      for (const url of [null, 'javascript:alert(1)', 'http://x.example.com/']) {
        const r = await toStep3(null, { post: { status: 200, body: { ...BOOKED, redirect_url: url, texts_off: true } } });
        r.identity();
        r.book();
        await until(() => r.visible('thankyou'), 'the thank-you');
        expect([url, r.doc.getElementById('continue-row'), !!r.doc.getElementById('texts-off')]).toEqual([url, null, true]);
      }
    });

    // afterBooked alone, in a vm: what the full page and a framed page do with `stay`.
    function runAfterBooked(url, stay, framed) {
      const posted = [], timers = [], appended = [];
      const self = {};
      const win = { self, top: framed ? {} : self, parent: { postMessage: (m, o) => posted.push([m, o]) }, location: { assign: (u) => { win.assigned = u; } } };
      const el = () => ({ appendChild(c) { (this.kids = this.kids || []).push(c); } });
      const ctx = {
        window: win, slug: 'consult', REDIRECT_BEAT_MS: 1500, URL, qs: new URLSearchParams(''),
        document: { referrer: '', createElement: () => el() },
        E: () => ({ appendChild: (c) => appended.push(c) }), scheduleResize: () => {},
        setTimeout: (fn, ms) => timers.push([fn, ms]),
      };
      vm.createContext(ctx);
      vm.runInContext(['afterBooked', 'httpsUrl'].map((n) => fnSrc(RAW('book.html'), n)).join('\n'), ctx);
      ctx.afterBooked(url, stay);
      timers.forEach(([fn]) => fn());
      return { posted, timers: timers.map((t) => t[1]), appended, assigned: win.assigned };
    }

    test('afterBooked: the full page leaves by itself only when it is not staying; a framed page tells its parent either way', () => {
      const U = 'https://firm.example.com/thanks';
      const leave = runAfterBooked(U, false, false);
      expect([leave.assigned, leave.timers, leave.appended.length]).toEqual([U, [1500], 0]);
      const stay = runAfterBooked(U, true, false);
      expect([stay.assigned, stay.timers, stay.appended.length]).toEqual([undefined, [], 1]);
      expect([stay.appended[0].id, stay.appended[0].kids[0].href, stay.appended[0].kids[0].textContent]).toEqual(['continue-row', U, 'Continue']);
      for (const s of [true, false]) {
        const f = runAfterBooked(U, s, true);
        expect([s, f.posted, f.assigned, f.timers, f.appended.length]).toEqual([s, [[{ type: 'yc-booking', event: 'booked', slug: 'consult', redirect_url: U }, '*']], undefined, [], 0]);
      }
    });
  });

  test('the markup: the box sits between the messages and the button, empty until the script fills it; nothing is built from a string of HTML', () => {
    const html = RAW('book.html');
    const box = '<div class="consent hidden" id="sms-consent"></div>';
    expect(html.split(box).length).toBe(2);
    expect(html.indexOf('id="info-msg"')).toBeLessThan(html.indexOf(box));
    expect(html.slice(html.indexOf(box) + box.length, html.indexOf('<button class="book-btn" id="book-btn"')).trim()).toBe('');
    for (const [a, b] of [['function pageConsent()', 'function consentMissing()'], ['function textsOffNote(body)', '// An absolute https URL string, or null.'], ['function afterBooked(url, stay)', 'function textsOffNote(body)']]) {
      const fn = html.slice(html.indexOf(a), html.indexOf(b));
      expect(fn.length).toBeGreaterThan(300);
      expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
    }
    // the wording wraps and keeps its new lines; the box does not shrink beside it
    expect(html).toContain('.consent .consent-text { white-space: pre-line; overflow-wrap: anywhere; min-width: 0; }');
    expect(html).toContain('.consent label.consent-row input { flex: 0 0 auto; width: auto; margin: 3px 0 0; }');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/bookingviewsmanager.html — the Text message consent card', () => {
  const VIEW = (id, slug, extra = {}) => ({
    id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
    appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
    min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
    identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
    thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
    create_case_type: null, share_image_url: null, questions: null, sms_consent_mode: null, sms_consent_text: null, ...extra,
  });
  const BARE_VIEW = (() => { const v = VIEW(4, 'bare'); delete v.sms_consent_mode; delete v.sms_consent_text; return v; })();
  const VIEWS = [
    VIEW(1, 'plain'),
    VIEW(2, 'notice', { sms_consent_mode: 'notice', sms_consent_text: WORDING }),
    VIEW(3, 'required', { sms_consent_mode: 'required', sms_consent_text: WORDING }),
    BARE_VIEW,
    VIEW(5, 'evil', { sms_consent_mode: 'required', sms_consent_text: IMG + '\n' + SCRIPT }),
    VIEW(6, 'kept', { sms_consent_mode: null, sms_consent_text: 'kept for later' }),
    VIEW(7, 'odd', { sms_consent_mode: 'optional', sms_consent_text: 42 }),
  ];

  async function boot() {
    const calls = [];
    const clone = (x) => JSON.parse(JSON.stringify(x));
    async function api(endpoint, method = 'GET', payload) {
      calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
      const p = String(endpoint).split('?')[0];
      if (method !== 'GET') return { status: 'success', id: 50 };
      if (p === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat Provider' }] };
      if (p === '/api/hooks') return { hooks: [] };
      if (p === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consultation' }] };
      if (p === '/api/booking-views') return { views: clone(VIEWS) };
      if (p === '/api/brands') return { status: 'success', brands: [] };
      return {};
    }
    const dom = new JSDOM(BARE('bookingviewsmanager.html'), {
      runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.apiSend = api;
        window.firmData = { settings: { case_types: { Bankruptcy: [] } }, publicUrl: 'https://firm.example' };
        window.Element.prototype.scrollIntoView = () => {};
        window.confirm = () => { throw new Error('unexpected confirm'); };
      },
    });
    const w = dom.window;
    OPEN.push(w);
    await flush();
    const $ = (sel) => w.document.querySelector(sel);
    const click = async (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
    return {
      w, $, calls, click,
      openView: (id) => click($(`tr[data-id="${id}"] td`)),
      save: () => click($('#f-save')),
      mode: (v) => { $('#f-sms-consent-mode').value = v; $('#f-sms-consent-mode').dispatchEvent(new w.Event('change', { bubbles: true })); },
      type: (v) => { $('#f-sms-consent-text').value = v; $('#f-sms-consent-text').dispatchEvent(new w.Event('input', { bubbles: true })); },
      shown: () => [$('#f-sms-consent-mode').value, $('#f-sms-consent-text').value, $('#f-sms-consent-count').textContent],
      writes: () => calls.filter((c) => c.method !== 'GET'),
      sent: () => { const b = calls.filter((c) => c.method !== 'GET').slice(-1)[0].payload; return [b.sms_consent_mode, b.sms_consent_text]; },
      err: () => ($('#modal-err').classList.contains('show') ? $('#modal-err').textContent : null),
    };
  }

  test('the stored pair is shown as it is and saved back unchanged; off — and a row from before the columns — saves null, null', async () => {
    for (const [id, shown, sent] of [
      [1, ['', '', '0'], [null, null]],
      [4, ['', '', '0'], [null, null]],
      [2, ['notice', WORDING, String(WORDING.length)], ['notice', WORDING]],
      [3, ['required', WORDING, String(WORDING.length)], ['required', WORDING]],
      [6, ['', 'kept for later', '14'], [null, 'kept for later']],       // wording kept while the mode is off
      [7, ['', '', '0'], [null, null]],                                  // a mode the page does not know reads as off
    ]) {
      const t = await boot();
      await t.openView(id);
      expect([id, t.shown()]).toEqual([id, shown]);
      await t.save();
      expect(t.writes().map((c) => [c.method, c.endpoint])).toEqual([['PATCH', `/api/booking-views/${id}`]]);
      expect([id, t.sent()]).toEqual([id, sent]);
    }
  });

  test('the three modes, in the select; the wording is trimmed on the way out; the counter follows the typing', async () => {
    const t = await boot();
    await t.openView(1);
    expect([...t.$('#f-sms-consent-mode').options].map((o) => o.value)).toEqual(['', 'notice', 'required']);
    t.type('abc');
    expect(t.$('#f-sms-consent-count').textContent).toBe('3');
    t.type('  ' + WORDING + ' \n');
    expect(t.$('#f-sms-consent-count').textContent).toBe(String(WORDING.length + 4));
    t.mode('required');
    await t.save();
    expect([t.err(), t.sent()]).toEqual([null, ['required', WORDING]]);
  });

  test('a new view starts off, with no wording supplied: only a placeholder, which is never sent', async () => {
    const t = await boot();
    await t.openView(3);
    await t.click(t.$('#new-btn'));
    expect(t.shown()).toEqual(['', '', '0']);
    expect(t.$('#f-sms-consent-text').placeholder).toBe('The wording your attorney has approved for text messages. It is shown exactly as written, as plain text.');
    expect(t.$('#f-sms-consent-text').defaultValue).toBe('');
    expect(t.$('#f-sms-consent-text').maxLength).toBe(600);
  });

  test('mistakes are said before the save, and nothing is sent', async () => {
    for (const [mode, text, words] of [
      ['notice', '', 'Text message consent: write the wording the page shows (your attorney approves it), or choose Off.'],
      ['required', '   \n ', 'Text message consent: write the wording the page shows (your attorney approves it), or choose Off.'],
      ['required', 'x'.repeat(601), 'Text message consent: the wording is longer than 600 characters.'],
      ['', 'x'.repeat(601), 'Text message consent: the wording is longer than 600 characters.'],
    ]) {
      const t = await boot();
      await t.openView(1);
      t.mode(mode);
      t.type(text);
      await t.save();
      expect([mode, text.length, t.err(), t.writes()]).toEqual([mode, text.length, words, []]);
    }
    // exactly 600 is the most, and it saves
    const t = await boot();
    await t.openView(1);
    t.mode('notice');
    t.type('x'.repeat(600));
    await t.save();
    expect([t.err(), t.sent()]).toEqual([null, ['notice', 'x'.repeat(600)]]);
  });

  test('a stored wording is put in the textarea as a value: markup in it makes no element', async () => {
    const t = await boot();
    const before = t.w.document.querySelectorAll('img, script').length;
    await t.openView(5);
    expect(t.shown()).toEqual(['required', IMG + '\n' + SCRIPT, String((IMG + '\n' + SCRIPT).length)]);
    expect(t.w.document.querySelectorAll('img, script').length).toBe(before);
    expect(t.$('#f-sms-consent-text').children.length).toBe(0);
    expect(t.w.__pwned).toBeUndefined();
    await t.save();
    expect(t.sent()).toEqual(['required', IMG + '\n' + SCRIPT]);
  });

  test('opening another view replaces the pair', async () => {
    const t = await boot();
    await t.openView(3);
    await t.openView(1);
    expect(t.shown()).toEqual(['', '', '0']);
    await t.openView(2);
    expect(t.shown()[0]).toBe('notice');
  });

  test('the markup: after Questions and before Confirmation, hints by class, no default wording, no inline style or handler', () => {
    const html = RAW('bookingviewsmanager.html');
    const a = html.indexOf('<h4>Text message consent (optional)</h4>');
    const b = html.indexOf('<h4>Confirmation &amp; hook</h4>');
    expect(a).toBeGreaterThan(html.indexOf('<h4>Questions (optional)</h4>'));
    expect(b).toBeGreaterThan(a);
    const card = html.slice(a, b);
    expect(card).toContain('<label for="f-sms-consent-mode">On the booking page</label>');
    expect(card).toContain('<label for="f-sms-consent-text">Consent wording</label>');
    expect(card).toMatch(/<textarea id="f-sms-consent-text" rows="4" maxlength="600" placeholder="[^"]+"><\/textarea>/);   // empty: no wording ships
    expect((card.match(/<div class="hint">/g) || []).length).toBe(2);
    expect(card).not.toMatch(/style=|\son[a-z]+=/);
    const fn = html.slice(html.indexOf('function syncConsentCount()'), html.indexOf('function openEditor('));
    expect(fn.length).toBeGreaterThan(300);
    expect(html.indexOf('function openEditor(')).toBeGreaterThan(0);   // the end marker is there: -1 would read the whole page
    expect(fn).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\.style\b|cssText/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/apptform2.html — the consent line of "Intake answers"', () => {
  const APPT = (intake) => ({
    appt_id: 5, appt_status: 'Scheduled', appt_client_id: 77, contact_name: 'Pat Visitor', contact_phone: '3135550100', contact_email: 'pat@example.test',
    appt_type: 'Consult', type_key: 'iss', appt_platform: 'telephone', appt_date: '2026-07-07T14:30:00.000Z', appt_length: 30, appt_with: 1, user_name: 'Sam',
    appt_case_id: '', appt_note: '', appt_intake: intake,
  });
  const CONSENT = (extra) => ({ mode: 'required', text: WORDING, ticked: true, view_id: 7, host: 'book.example.test', ip: '203.0.113.9', user_agent: 'UA/1', at: '2026-07-02T16:00:00.000Z', ...extra });
  const SNAP = (consent, extra = {}) => ({ v: 1, view_id: 7, view_slug: 'bk-consult', questions: [], ...extra, consent });
  const TICKED = 'Text message consent \u2014 the visitor ticked the checkbox under this wording';
  const NOT_TICKED = 'Text message consent \u2014 the checkbox under this wording was NOT ticked';
  const NOTICE = 'Text message consent \u2014 this wording was shown on the booking page (a notice, no checkbox)';

  async function boot(appt) {
    const own = (name) => '<script>' + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8') + '</script>';
    const html = RAW('apptform2.html')
      .replace('<script src="/js/ycPager.js"></script>', () => own('ycPager.js'))
      .replace('<script src="/js/yc-frame-fit.js"></script>', () => own('yc-frame-fit.js'))
      .replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
    const dom = new JSDOM(html, {
      runScripts: 'dangerously', url: 'https://app.test/apptform2.html?apptID=5', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(window) {
        window.Swal = { mixin: () => ({ fire: () => {} }), fire: async () => ({}) };
        window.apiSend = async (p) => { if (p === '/api/appts/5') return { data: JSON.parse(JSON.stringify(appt)) }; throw new Error('unscripted: ' + p); };
        window.addFile = () => {};
      },
    });
    const w = dom.window;
    OPEN.push(w);
    await until(() => w.document.getElementById('apptView').style.display === 'block', 'the appointment rendered');
    await flush();
    const doc = w.document;
    const state = [doc.getElementById('apptView').style.display, doc.getElementById('pickerView').style.display, doc.getElementById('statusBadge').textContent];
    if (state.join('|') !== 'block|none|Scheduled' || !doc.getElementById('actionBar').childNodes.length) throw new Error('the appointment did not render whole: ' + state.join('|'));
    return {
      w, doc,
      section: () => doc.getElementById('intakeSection'),
      items: () => [...doc.querySelectorAll('#intakeList .intake-item')].map((x) => [x.querySelector('.intake-q').textContent, x.querySelector('.intake-a').textContent]),
    };
  }

  test('how it was shown, then the wording itself: ticked, not ticked, a notice', async () => {
    for (const [c, how] of [
      [CONSENT(), TICKED],
      [CONSENT({ ticked: false }), NOT_TICKED],
      [CONSENT({ ticked: 1 }), NOT_TICKED],                              // only the boolean true is a tick
      [(() => { const x = CONSENT({ mode: 'notice' }); delete x.ticked; return x; })(), NOTICE],
      [CONSENT({ mode: 'notice' }), NOTICE],                             // a notice has no tick to report
    ]) {
      const t = await boot(APPT(SNAP(c)));
      expect(t.section().style.display).toBe('block');
      expect(t.items()).toEqual([[how, WORDING]]);
    }
  });

  test('it comes last, after the questions and the typed number, and shows neither the address nor the browser', async () => {
    const t = await boot(APPT(SNAP(CONSENT(), { questions: [{ id: 'q', label: 'Own a home?', type: 'yes_no', required: false, answer: 'no' }], typed_phone: '3135550199' })));
    expect(t.items().map((i) => i[0])).toEqual(['Own a home?', 'Phone typed on the booking page', TICKED]);
    const text = t.doc.getElementById('intakeList').textContent;
    expect(text).not.toContain('203.0.113.9');
    expect(text).not.toContain('UA/1');
  });

  test('a block that is not one adds no line', async () => {
    for (const c of [null, undefined, 'required', ['x'], {}, { mode: 'required' }, { mode: 'required', text: 5 }, { mode: 'optional', text: 'x' }, { text: 'x' }]) {
      const t = await boot(APPT(SNAP(c)));
      expect([JSON.stringify(c), t.section().style.display, t.items()]).toEqual([JSON.stringify(c), 'none', []]);
    }
  });

  test('the wording is text: markup in it makes no element and runs nothing', async () => {
    for (const mode of ['required', 'notice']) {
      const t = await boot(APPT(SNAP(CONSENT({ mode, text: IMG + '\n' + SCRIPT }))));
      expect(t.items()).toEqual([[mode === 'required' ? TICKED : NOTICE, IMG + '\n' + SCRIPT]]);
      expect(t.doc.getElementById('intakeList').querySelectorAll('img, script').length).toBe(0);
      expect(t.doc.querySelectorAll('#intakeList .intake-item *').length).toBe(2);
      expect(t.w.__pwned).toBeUndefined();
    }
  });
});
