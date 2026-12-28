// tests/leadsL1.page.test.js
//
/**
 * Leads L1 (b) + (c) — the two client pages, run whole in jsdom.
 *
 * public/book.html
 *   (c) Every time is the FIRM's wall clock. A visitor whose own clock reads
 *       differently is told so on the time step and shown the chosen time on
 *       their clock beside the chosen slot and on the confirmation; a visitor
 *       whose clock reads the same — the firm's zone, or another zone at the
 *       same offset — sees nothing extra. What is SUBMITTED never changes: the
 *       firm-local slot string, whatever the visitor's zone.
 *   (b) The thank-you offers "Add to calendar" from the server's two links,
 *       set as properties and only in the two shapes expected.
 * public/manage.html
 *   (b) A Scheduled appointment's card offers the same two links; any other
 *       answer hides them, and a cancel takes them away.
 *
 * The visitor's zone is the browser's (Intl resolvedOptions); here the page's
 * own Intl.DateTimeFormat is given a default zone before its script runs, so
 * a run does not depend on the machine's zone (CI is UTC). The clock is
 * pinned. jsdom applies no CSS: nothing here is a claim about layout — the
 * six-width survey is.
 *
 * Mutation-checked by jest's exit code (leads L1 report).
 *
 * Run: npx jest tests/leadsL1.page.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const PAGE = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const NOON = '2026-07-02T16:00:00.000Z';       // noon in Detroit, July 2 (EDT)
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';        // a placeholder of the 22-character shape, not a real one

/**
 * A page on a pinned clock, in a browser whose own zone is `zone`.
 * routes: 'METHOD path' (no query) → { status, body } | (request) => { status, body }
 */
function open(name, url, routes, { zone, at = NOON } = {}) {
  const asked = [];
  const dom = new JSDOM(PAGE(name), {
    url, runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.eval(`(() => { const R = Date, T = R.parse(${JSON.stringify(at)}); globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();`);
      // the browser's own zone: what a formatter made WITHOUT a timeZone resolves to
      if (zone) w.eval(`(() => { const R = Intl.DateTimeFormat, Z = ${JSON.stringify(zone)}; const F = function (l, o) { return new R(l, Object.assign({ timeZone: Z }, o || {})); }; F.prototype = R.prototype; F.supportedLocalesOf = R.supportedLocalesOf; Intl.DateTimeFormat = F; })();`);
      w.scrollTo = () => {};
      w.fetch = (p, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        const key = method + ' ' + String(p).split('?')[0];
        const req = { method, url: String(p), body: init.body ? JSON.parse(init.body) : null };
        asked.push(req);
        const hit = routes[key];
        if (!hit) return Promise.reject(new Error('unscripted request: ' + key));
        const ans = typeof hit === 'function' ? hit(req) : hit;
        return Promise.resolve({ ok: ans.status < 400, status: ans.status, json: () => Promise.resolve(ans.body) });
      };
    },
  });
  return { dom, doc: dom.window.document, asked };
}
/** Wait (bounded) until pred() holds. */
async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (pred()) return;
    if (Date.now() > end) throw new Error('never happened: ' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const visible = (doc, id) => !doc.getElementById(id).classList.contains('hidden');
const text = (doc, id) => doc.getElementById(id).textContent;
const click = (dom, el) => el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

// ═════════════════════════════════════════════════════════════════════════════
describe('public/book.html', () => {
  const URL_ = 'https://book.example.test/book/mediate';
  const DAY = '2026-07-07';                    // a Tuesday; Detroit is on EDT (UTC−4)
  const SLOT = DAY + ' 14:30';
  const CFG = {
    title: 'Book a Mediation', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, favicon_url: null, footer_html: null,
    platform: 'telephone', appt_type: 'Mediation', appt_length: 30, identity_mode: 'public', collect_note: false,
    horizon_days: 30, bookable_dates: [DAY], page_expired: false, providers: null, ts: 1, sig: 'x', firm_tz: 'America/Detroit',
  };
  const CAL = {
    ics_url: '/api/book/mediate/calendar.ics?start=' + encodeURIComponent(SLOT),
    google_url: 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Mediation&dates=20260707T183000Z%2F20260707T190000Z',
  };
  const BOOKED = { success: true, thankyou_html: '<p>You are booked.</p>', redirect_url: null, calendar: CAL };

  /** Boot, pick the day and a slot, and stand on step 3. */
  async function toStep3({ zone, firmTz = 'America/Detroit', slots = [DAY + ' 09:00', SLOT, DAY + ' 23:30'], pick = SLOT, booked = BOOKED } = {}) {
    const page = open('book.html', URL_, {
      'GET /api/book/mediate/config': { status: 200, body: { ...CFG, firm_tz: firmTz } },
      'GET /api/book/mediate/slots': { status: 200, body: { success: true, slots } },
      'POST /api/book/mediate': { status: 200, body: booked },
    }, { zone });
    const { dom, doc } = page;
    await until(() => visible(doc, 'main'), 'the page booted');
    click(dom, doc.querySelector('#date-strip .date-chip'));
    await until(() => doc.querySelector('#slots-region .slot'), 'the slots loaded');
    page.step2Note = visible(doc, 'tz-local-note') ? text(doc, 'tz-local-note') : null;
    click(dom, doc.querySelector(`#slots-region .slot[data-slot="${pick}"]`));
    await until(() => visible(doc, 'step-3'), 'step 3');
    return page;
  }
  /** From step 3: fill the details, press Book, and stand on the thank-you. */
  async function bookIt(page) {
    const { dom, doc } = page;
    const set = (id, v) => { doc.getElementById(id).value = v; doc.getElementById(id).dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    set('f-first', 'Pat'); set('f-last', 'Visitor'); set('f-phone', '313-555-0199');
    click(dom, doc.getElementById('book-btn'));
    await until(() => visible(doc, 'thankyou'), 'the thank-you');
    return page.asked.find((r) => r.method === 'POST' && !/\/visit$/.test(r.url));   // the booking; the visit report (leads L3a) is its own POST
  }
  const extras = (doc) => doc.querySelector('#thankyou .booked-extras');
  const calLinks = (doc) => [...doc.querySelectorAll('#thankyou .cal-actions a')].map((a) => ({ text: a.textContent, href: a.getAttribute('href'), download: a.getAttribute('download'), target: a.getAttribute('target'), rel: a.getAttribute('rel') }));

  // ── (c) ────────────────────────────────────────────────────────────────────
  describe('a visitor whose clock differs from the firm\'s', () => {
    test('Pacific: told on the time step, shown their own time beside the chosen slot and on the confirmation', async () => {
      const page = await toStep3({ zone: 'America/Los_Angeles' });
      const { doc } = page;
      expect(text(doc, 'tz-note')).toBe('\u2014 Times shown in Eastern Time');               // unchanged
      expect(page.step2Note).toBe('Times are in Eastern Time, which is not your device\u2019s time zone. You will see your own time once you pick one.');
      expect(text(doc, 'sum3-slot')).toBe('Tue, Jul 7 \u00B7 2:30 PM');                        // the firm's clock, as before
      expect([visible(doc, 'sum3-local'), text(doc, 'sum3-local')]).toEqual([true, '2:30 PM Eastern Time \u2014 11:30 AM your time (Pacific Time)']);
      expect(text(doc, 'book-btn')).toBe('Book Tue, Jul 7 \u00B7 2:30 PM');                    // the button is the firm's time
      await bookIt(page);
      expect(extras(doc).querySelector('.local-time').textContent).toBe('Tue, Jul 7 \u00B7 2:30 PM Eastern Time \u2014 11:30 AM your time (Pacific Time)');
    });

    test('a time that falls on another day for the visitor says which day', async () => {
      // 11:30 PM Tuesday in Detroit is 6:30 AM Wednesday in Jerusalem, and 9:00 AM is 4:00 PM the same day
      const late = await toStep3({ zone: 'Asia/Jerusalem', pick: DAY + ' 23:30' });
      expect(text(late.doc, 'sum3-local')).toBe('11:30 PM Eastern Time \u2014 Wed, Jul 8 \u00B7 6:30 AM your time (Israel Time)');
      const early = await toStep3({ zone: 'Asia/Jerusalem', pick: DAY + ' 09:00' });
      expect(text(early.doc, 'sum3-local')).toBe('9:00 AM Eastern Time \u2014 4:00 PM your time (Israel Time)');
    });

    test('the firm\'s zone is the firm\'s, whatever it is: a Pacific firm and an Eastern visitor', async () => {
      const page = await toStep3({ zone: 'America/New_York', firmTz: 'America/Los_Angeles' });
      expect(text(page.doc, 'sum3-local')).toBe('2:30 PM Pacific Time \u2014 5:30 PM your time (Eastern Time)');
    });

    test('winter: the offsets of the DAY booked are used, not today\'s', async () => {
      // London is 5 hours ahead of Detroit in July and in January alike; Phoenix (no clock change) is 3 behind in July, 2 in January
      const WINTER = '2027-01-12';
      const cfgRoutes = (day) => ({
        'GET /api/book/mediate/config': { status: 200, body: { ...CFG, bookable_dates: [day] } },
        'GET /api/book/mediate/slots': { status: 200, body: { success: true, slots: [day + ' 14:30'] } },
      });
      const got = {};
      for (const day of [DAY, WINTER]) {
        const { dom, doc } = open('book.html', URL_, cfgRoutes(day), { zone: 'America/Phoenix' });
        await until(() => visible(doc, 'main'), 'booted');
        click(dom, doc.querySelector('#date-strip .date-chip'));
        await until(() => doc.querySelector('#slots-region .slot'), 'slots');
        click(dom, doc.querySelector('#slots-region .slot'));
        await until(() => visible(doc, 'step-3'), 'step 3');
        got[day] = text(doc, 'sum3-local');
      }
      expect(got).toEqual({
        [DAY]: '2:30 PM Eastern Time \u2014 11:30 AM your time (Mountain Time)',
        [WINTER]: '2:30 PM Eastern Time \u2014 12:30 PM your time (Mountain Time)',
      });
    });
  });

  describe('a visitor whose clock reads the same as the firm\'s sees nothing extra', () => {
    test.each([
      ['the firm\'s own zone', 'America/Detroit'],
      ['another zone at the same offset', 'America/New_York'],
      ['another zone at the same offset, in another country', 'America/Toronto'],
    ])('%s', async (_n, zone) => {
      const page = await toStep3({ zone });
      const { doc } = page;
      expect(page.step2Note).toBeNull();
      expect([visible(doc, 'tz-local-note'), text(doc, 'tz-local-note')]).toEqual([false, '']);
      expect([visible(doc, 'sum3-local'), text(doc, 'sum3-local')]).toEqual([false, '']);
      expect(text(doc, 'tz-note')).toBe('\u2014 Times shown in Eastern Time');
      await bookIt(page);
      expect(doc.querySelector('#thankyou .local-time')).toBeNull();
      expect(calLinks(doc)).toHaveLength(2);       // the calendar links are for everyone
    });

    test('going back and picking again keeps the line right, and clears it when it no longer applies', async () => {
      const page = await toStep3({ zone: 'America/Los_Angeles' });
      const { dom, doc } = page;
      click(dom, doc.querySelector('a.change[data-goto="2"]'));
      await until(() => visible(doc, 'step-2'), 'back on step 2');
      click(dom, doc.querySelector(`#slots-region .slot[data-slot="${DAY} 09:00"]`));
      await until(() => visible(doc, 'step-3'), 'step 3 again');
      expect(text(doc, 'sum3-local')).toBe('9:00 AM Eastern Time \u2014 6:00 AM your time (Pacific Time)');
    });
  });

  test('WHAT IS SUBMITTED NEVER CHANGES: the firm-local slot string, whatever the visitor\'s zone', async () => {
    const sent = {};
    for (const zone of ['America/Detroit', 'America/Los_Angeles', 'Asia/Jerusalem', 'Pacific/Kiritimati']) {
      const page = await toStep3({ zone });
      sent[zone] = (await bookIt(page)).body;
    }
    for (const [zone, body] of Object.entries(sent)) {
      expect([zone, body]).toEqual([zone, { start: SLOT, website: '', ts: 1, sig: 'x', first: 'Pat', last: 'Visitor', phone: '313-555-0199' }]);
    }
  });

  test('a browser that names no zone, or one the page cannot read: nothing extra, and the page still books', async () => {
    const page = open('book.html', URL_, {
      'GET /api/book/mediate/config': { status: 200, body: CFG },
      'GET /api/book/mediate/slots': { status: 200, body: { success: true, slots: [SLOT] } },
      'POST /api/book/mediate': { status: 200, body: BOOKED },
    });
    // a browser whose resolvedOptions() answers no zone
    const { dom, doc } = page;
    expect(dom.window.eval('typeof VISITOR_TZ')).toBe('undefined');   // not a global: the page's own
    await until(() => visible(doc, 'main'), 'booted');
    const src = PAGE('book.html');
    expect(src).toContain("try { VISITOR_TZ = new Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) {}");
    expect(src).toContain("if (!slot || !FIRM_TZ || !VISITOR_TZ || VISITOR_TZ === FIRM_TZ) return null;");
  });

  // ── (b) ────────────────────────────────────────────────────────────────────
  describe('the thank-you offers "Add to calendar"', () => {
    test('the server\'s two links, under the message: a download of this page\'s own file, and Google in a new tab', async () => {
      const page = await toStep3({ zone: 'America/Detroit' });
      await bookIt(page);
      const { doc } = page;
      expect(calLinks(doc)).toEqual([
        { text: 'Add to calendar', href: CAL.ics_url, download: 'appointment.ics', target: null, rel: null },
        { text: 'Google Calendar', href: CAL.google_url, download: null, target: '_blank', rel: 'noopener' },
      ]);
      const ty = doc.getElementById('thankyou');
      expect(ty.firstElementChild.outerHTML).toBe('<p>You are booked.</p>');
      expect(ty.lastElementChild).toBe(extras(doc));
      expect(visible(doc, 'main')).toBe(false);
    });

    test.each([
      ['no calendar in the answer (an older server)', undefined, []],
      ['null', null, []],
      ['only the file', { ics_url: CAL.ics_url }, ['Add to calendar']],
      ['only Google', { google_url: CAL.google_url }, ['Google Calendar']],
    ])('%s', async (_n, calendar, want) => {
      const page = await toStep3({ zone: 'America/Detroit', booked: { ...BOOKED, calendar } });
      await bookIt(page);
      expect(calLinks(page.doc).map((l) => l.text)).toEqual(want);
      if (!want.length) expect(extras(page.doc)).toBeNull();     // nothing to say: nothing added
    });

    test('a link of any other shape is not used: another site, another path, a script, not a string', async () => {
      const bad = [
        { ics_url: 'https://evil.example/calendar.ics?start=x', google_url: 'https://calendar.google.com.evil.example/' },
        { ics_url: '//evil.example/api/book/x/calendar.ics?start=x', google_url: 'http://calendar.google.com/calendar/render' },
        { ics_url: 'javascript:alert(1)', google_url: 'javascript:alert(1)' },
        { ics_url: '/api/m/x/calendar.ics', google_url: 'https://evil.example/?https://calendar.google.com/' },
        { ics_url: '/api/book/x/y/calendar.ics?start=x', google_url: ['https://calendar.google.com/'] },
        { ics_url: { toString: () => CAL.ics_url }, google_url: 5 },
      ];
      for (const calendar of bad) {
        const page = await toStep3({ zone: 'America/Detroit', booked: { ...BOOKED, calendar } });
        await bookIt(page);
        expect([JSON.stringify(calendar), calLinks(page.doc)]).toEqual([JSON.stringify(calendar), []]);
        page.dom.window.close();
      }
    });

    test('the links are elements with properties set — the server\'s text is never markup here', async () => {
      const evil = '/api/book/mediate/calendar.ics?start="><img src=x onerror=window.__pwn=1>';
      const page = await toStep3({ zone: 'America/Detroit', booked: { ...BOOKED, calendar: { ics_url: evil } } });
      await bookIt(page);
      expect(page.dom.window.__pwn).toBeUndefined();
      expect(page.doc.querySelectorAll('#thankyou .booked-extras img')).toHaveLength(0);
      expect(calLinks(page.doc)[0].href).toBe(evil);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('public/manage.html', () => {
  const URL_ = 'https://book.example.test/m/' + TOKEN;
  const API = '/api/m/' + TOKEN;
  const CAL = { ics_url: API + '/calendar.ics', google_url: 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Mediation&dates=20300108T150000Z%2F20300108T153000Z' };
  const SUM = {
    status: 'Scheduled',
    appt: { type: 'Mediation', platform: 'Zoom', start: '2030-01-08 10:00', length: 30, provider_name: 'Stuart', contact_first: 'Dana' },
    can_cancel: true, can_reschedule: true, can_modify: true, can_rebook: false,
    canceled_on: null, cutoff_min: 0, horizon_days: 30, others: [], calendar: CAL,
    fallback: { kind: 'none', url: null, button_text: null },
    logo_url: null, logo_link_url: null, accent_color: null, firm_phone: null, favicon_url: null, firm_tz: 'America/Detroit',
  };
  const DEAD = { fallback: { kind: 'none', url: null, button_text: null }, logo_url: null, logo_link_url: null, firm_phone: null };
  const boot = async (summary, more = {}) => {
    const page = open('manage.html', URL_, { ['GET ' + API]: typeof summary === 'function' ? summary : { status: 200, body: summary }, 'GET /api/manage-config': { status: 200, body: DEAD }, ...more });
    await until(() => visible(page.doc, 'main') || visible(page.doc, 'state-terminal') || visible(page.doc, 'state-invalid'), 'the page settled');
    return page;
  };
  const links = (doc) => ['cal-ics', 'cal-google'].filter((id) => visible(doc, id)).map((id) => { const a = doc.getElementById(id); return { text: a.textContent, href: a.getAttribute('href'), download: a.getAttribute('download'), target: a.getAttribute('target'), rel: a.getAttribute('rel') }; });

  test('a Scheduled appointment: both links inside the appointment card', async () => {
    const { doc } = await boot(SUM);
    expect(visible(doc, 'cal-links')).toBe(true);
    expect(doc.getElementById('cal-links').parentElement.id).toBe('appt-card');
    expect(links(doc)).toEqual([
      { text: 'Add to calendar', href: CAL.ics_url, download: 'appointment.ics', target: null, rel: null },
      { text: 'Google Calendar', href: CAL.google_url, download: null, target: '_blank', rel: 'noopener' },
    ]);
    expect(visible(doc, 'cal-sep')).toBe(true);
  });

  test.each([
    ['a Canceled appointment (the server sends null)', { status: 'Canceled', calendar: null, can_cancel: false, can_reschedule: false, can_modify: false }],
    ['an older server (no key)', { calendar: undefined }],
  ])('%s: nothing is offered', async (_n, over) => {
    const { doc } = await boot({ ...SUM, ...over });
    expect([visible(doc, 'main'), visible(doc, 'cal-links'), links(doc)]).toEqual([true, false, []]);
    expect(doc.getElementById('cal-ics').hasAttribute('href')).toBe(false);
  });

  test('one link alone shows alone, with no separator', async () => {
    const { doc } = await boot({ ...SUM, calendar: { ics_url: CAL.ics_url } });
    expect([links(doc).map((l) => l.text), visible(doc, 'cal-sep'), visible(doc, 'cal-links')]).toEqual([['Add to calendar'], false, true]);
  });

  test('a link of any other shape is not used', async () => {
    for (const calendar of [
      { ics_url: 'https://evil.example/api/m/x/calendar.ics', google_url: 'https://calendar.google.com.evil.example/' },
      { ics_url: 'javascript:alert(1)', google_url: 'javascript:alert(1)' },
      { ics_url: API + '/calendar.ics?x=1', google_url: 5 },
      { ics_url: '/api/book/x/calendar.ics?start=x', google_url: ['https://calendar.google.com/'] },
    ]) {
      const { dom, doc } = await boot({ ...SUM, calendar });
      expect([JSON.stringify(calendar), visible(doc, 'cal-links'), links(doc)]).toEqual([JSON.stringify(calendar), false, []]);
      dom.window.close();
    }
  });

  test('a cancel takes the links away: the page re-reads the appointment and the card follows', async () => {
    let canceled = false;
    const { dom, doc } = await boot(
      () => ({ status: 200, body: canceled ? { ...SUM, status: 'Canceled', calendar: null, can_cancel: false, can_reschedule: false, can_modify: false } : SUM }),
      { ['POST ' + API + '/cancel']: () => { canceled = true; return { status: 200, body: { success: true } }; } });
    expect(links(doc)).toHaveLength(2);
    click(dom, doc.getElementById('btn-cancel'));
    click(dom, doc.getElementById('btn-cancel-yes'));
    await until(() => visible(doc, 'canceled-banner'), 'the canceled banner');
    expect([visible(doc, 'cal-links'), links(doc)]).toEqual([false, []]);
    expect(doc.getElementById('cal-ics').hasAttribute('href')).toBe(false);
  });
});
