// tests/firmZoneFrontend.test.js
//
/**
 * Tenancy T8d-3 lane D — what the pages do with the firm's time zone, and
 * what they do when the firm has none set.
 *
 * Before: every reader did `firmTimezone || 'America/Detroit'` (and scripts.js
 * whenDate held 'America/New_York'), so a second firm with no zone saw the
 * first firm's wall clock, silently. Now the server's null stays null:
 *   - an instant is SHOWN in UTC with "UTC" in its text,
 *   - a firm wall-clock INPUT ("now" for a When, a Send-later pick, a new
 *     appointment time) is not offered or is refused, in words,
 *   - "today" (task pills, the Tasks badge) is the UTC day and the page says so.
 * With a zone nothing changed: each site is held to Intl in that zone, in a
 * zone that is not this machine's and not 4LSG's.
 *
 * Real code: the whole of public/scripts.js in jsdom, and each page's own
 * functions lifted by name beside it. Date is fixed inside each window (the
 * instants sit where the firm day and the UTC day differ). jsdom renders no
 * CSS: nothing here is a claim about layout.
 *
 * Run: npx jest tests/firmZoneFrontend.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const SCRIPTS = read('scripts.js');
const SHELL = read('index.html');
const UNSET = "This firm's time zone is not set";

function fnSrc(src, name) {
  const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
  if (!m) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let j = src.indexOf('{', m.index); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(m.index, j + 1);
  }
  throw new Error(`function ${name}: unbalanced`);
}

// 03:30 UTC on July 2: still July 1 in Los Angeles (and in Detroit).
const AT = '2026-07-02T03:30:00.000Z';
const LA = 'America/Los_Angeles';
const FIX_DATE = (iso) => `(() => { const R = Date, T = R.parse('${iso}');
  globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();`;

// The BROWSER's own zone, pinned: whatever zone the machine (or CI: UTC) runs in, a window given this reads `zone`
// wherever a page asks for "local" time — Date's local getters, toLocale*String and Intl.DateTimeFormat without a
// timeZone. A page that falls back to the browser's day instead of the UTC day is then wrong in every environment.
const BROWSER_ZONE = (zone) => `(() => { const Z = '${zone}', RF = Intl.DateTimeFormat, P = Date.prototype;
  const withZ = (o) => Object.assign({}, o, o && o.timeZone ? {} : { timeZone: Z });
  const F = function (l, o) { return new RF(l, withZ(o)); }; F.prototype = RF.prototype; F.supportedLocalesOf = RF.supportedLocalesOf;
  Intl.DateTimeFormat = F;
  const wall = (d) => Object.fromEntries(new RF('en-CA', { timeZone: Z, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, +x.value]));
  P.getFullYear = function () { return wall(this).year; }; P.getMonth = function () { return wall(this).month - 1; };
  P.getDate = function () { return wall(this).day; }; P.getHours = function () { return wall(this).hour; }; P.getMinutes = function () { return wall(this).minute; };
  for (const m of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) { const r = P[m]; P[m] = function (l, o) { return r.call(this, l, withZ(o)); }; }
})();`;
// 03:30 UTC on July 2 is 16:30 on July 1 there (UTC−11): the browser's day is not the UTC day.
const FAR_WEST = 'Pacific/Pago_Pago';

const SWAL_STUB = `
  window.__dialog = null; window.__validation = []; window.__toasts = []; window.__fired = [];
  window.Swal = {
    mixin: () => ({ fire: (o) => { window.__toasts.push(o); return Promise.resolve({}); } }),
    fire(o) {
      window.__fired.push(o);
      const box = document.createElement('div');
      box.className = 'swal2-html-container';
      box.innerHTML = o.html || '';
      document.body.appendChild(box);
      window.__dialog = o;
      return Promise.resolve({ isConfirmed: !!window.__answer });
    },
    showValidationMessage(m) { window.__validation.push(m); },
    close() {}, showLoading() {}, update() {},
  };`;

// Every window made here is closed after its test, passed or failed: a window
// left with a running timer (the header clock's) keeps the run from ending.
const OPEN = [];
const track = (w) => { OPEN.push(w); return w; };
afterEach(() => { while (OPEN.length) { try { OPEN.pop().close(); } catch (_) { /* already closed */ } } });

/** A window holding the whole of scripts.js. `firmData`: an object, or undefined for none. */
function shell({ firmData, body = '', extra = '', at = AT, browserZone = null } = {}) {
  const w = track(new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`, { url: 'https://app.4lsg.com/', runScripts: 'dangerously' }).window);
  if (firmData !== undefined) w.firmData = firmData;
  w.__posts = [];
  w.apiSend = async (url, method, b) => { w.__posts.push({ url, method, body: b }); return w.__answers && w.__answers[url] || { status: 'success' }; };
  w.eval(FIX_DATE(at) + (browserZone ? BROWSER_ZONE(browserZone) : '') + SWAL_STUB + '\n' + SCRIPTS + '\n' + extra
    + '\nwindow.__x = { firmZone, firmZoneOpts, firmWallParts, whenDate, firmNowLocalInput, firmParts, logDateHtml, logEnteredCsv, AddLogDialog, FIRM_ZONE_UNSET };');
  return w;
}
const tick = () => new Promise((r) => setTimeout(r, 0));

// ── scripts.js: the helper ───────────────────────────────────────────────────

describe('scripts.js firmZone / firmZoneOpts / firmWallParts', () => {
  test('the zone is the firm data\'s own string; anything else is null — never a default', () => {
    expect(shell({ firmData: { firmTimezone: LA } }).__x.firmZone()).toBe(LA);
    for (const v of [null, undefined, '', 0, 5, {}, ['America/Chicago'], true]) {
      expect([String(v), shell({ firmData: { firmTimezone: v } }).__x.firmZone()]).toEqual([String(v), null]);
    }
    expect(shell({ firmData: {} }).__x.firmZone()).toBeNull();
    expect(shell({}).__x.firmZone()).toBeNull();          // no firm data at all (top window: its own parent)
    expect(shell({}).__x.FIRM_ZONE_UNSET).toBe(UNSET);
  });

  test('a pane reads its parent\'s firm data; a parent it may not read is "not set", not an error', () => {
    const top = track(new JSDOM('<!DOCTYPE html><iframe></iframe>', { url: 'https://app.4lsg.com/', runScripts: 'dangerously' }).window);
    top.firmData = { firmTimezone: LA };
    const pane = top.document.querySelector('iframe').contentWindow;
    pane.eval(SWAL_STUB + SCRIPTS + '\nwindow.__z = firmZone;');
    expect(pane.__z()).toBe(LA);
    top.firmData = { firmTimezone: null };
    expect(pane.__z()).toBeNull();
    Object.defineProperty(top, 'firmData', { get() { throw new Error('cross-origin'); } });
    expect(pane.__z()).toBeNull();
  });

  test('firmZoneOpts: the firm\'s zone and nothing added — or UTC WITH its name in the text', () => {
    const o = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    const set = shell({ firmData: { firmTimezone: LA } }).__x;
    expect(JSON.parse(JSON.stringify(set.firmZoneOpts(o)))).toEqual({ ...o, timeZone: LA });
    expect(new Intl.DateTimeFormat('en-US', set.firmZoneOpts(o)).format(new Date(AT))).toBe('Jul 1, 8:30 PM');
    const unset = shell({ firmData: { firmTimezone: null } }).__x;
    expect(JSON.parse(JSON.stringify(unset.firmZoneOpts(o)))).toEqual({ ...o, timeZone: 'UTC', timeZoneName: 'short' });
    expect(new Intl.DateTimeFormat('en-US', unset.firmZoneOpts(o)).format(new Date(AT))).toBe('Jul 2, 3:30 AM UTC');
    expect(o).toEqual({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });   // the caller's object is not touched
  });

  test('firmWallParts: firm wall clock, or null — no parts in some other zone', () => {
    expect({ ...shell({ firmData: { firmTimezone: LA } }).__x.firmWallParts(new Date(AT)) })
      .toEqual({ year: '2026', month: '07', day: '01', hour: '20', minute: '30', second: '00' });
    expect({ ...shell({ firmData: { firmTimezone: 'Asia/Jerusalem' } }).__x.firmWallParts(new Date(AT)) })
      .toEqual({ year: '2026', month: '07', day: '02', hour: '06', minute: '30', second: '00' });
    expect(shell({ firmData: { firmTimezone: null } }).__x.firmWallParts(new Date(AT))).toBeNull();
  });
});

describe('scripts.js whenDate — an appointment time against the firm\'s now', () => {
  test('in the firm\'s zone: 8:30 PM July 1 in Los Angeles', () => {
    const { whenDate } = shell({ firmData: { firmTimezone: LA } }).__x;
    expect(whenDate('2026-07-01 20:31:00')).toBe('future');
    expect(whenDate('2026-07-01 20:29:00')).toBe('past');
    expect(whenDate('2026-07-02 03:00:00')).toBe('future');   // "past" by the UTC clock, by Detroit's (23:30) "future" too — only LA's 20:30 is asked
  });
  test('another firm, the same instant: 6:30 AM July 2 in Jerusalem', () => {
    const { whenDate } = shell({ firmData: { firmTimezone: 'Asia/Jerusalem' } }).__x;
    expect(whenDate('2026-07-02 06:29:00')).toBe('past');
    expect(whenDate('2026-07-01 23:45:00')).toBe('past');     // "future" in Detroit and in New York: the old fixed zone
  });
  test('no zone set: "unknown" — neither answer is given', () => {
    const { whenDate } = shell({ firmData: { firmTimezone: null } }).__x;
    expect(whenDate('2099-01-01 00:00:00')).toBe('unknown');
    expect(whenDate('2000-01-01 00:00:00')).toBe('unknown');
  });
  test('4LSG: America/Detroit reads the same wall clock the fixed America/New_York did (both sides of both clock changes)', () => {
    for (const iso of ['2026-01-15T17:00:00Z', '2026-07-15T16:00:00Z', '2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', '2026-11-01T05:59:00Z', '2026-11-01T06:00:00Z', '2027-03-14T07:00:00Z']) {
      const d = new Date(iso);
      expect([iso, d.toLocaleString('en-US', { timeZone: 'America/Detroit' })]).toEqual([iso, d.toLocaleString('en-US', { timeZone: 'America/New_York' })]);
    }
  });
});

// ── scripts.js: the two dialogs that take an appointment time ────────────────

describe('scripts.js — a new appointment\'s time is checked against the firm\'s now, or refused', () => {
  // The dialogs as SweetAlert opens them: the html rendered, didOpen run, and
  // the Confirm button's own hook (preConfirm) pressed by the test.
  function boot(firmTimezone) {
    const w = track(new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' }).window);
    const calls = [];
    w.apiSend = async (url, method, body) => {
      calls.push({ url, method, body });
      if (url === '/api/brands') return { status: 'success', brands: [] };
      if (url.startsWith('/api/calendar-types/options')) return { status: 'success', data: [{ option_id: 2, type_key: 'ss', label: 'Strategy Session', type_label: 'Strategy Session', length: 15, kind: 'meeting' }] };
      if (url === '/api/appts') return { status: 'success', appt_id: 500, title: 'ok', message: 'ok' };
      if (url === '/api/availability') return { slots: {} };
      return { status: 'success' };
    };
    w.firmData = { users: [{ user: 1, user_name: 'Stuart', does_appts: 1 }], settings: {}, currentUser: { user: 1 }, firmTimezone };
    const swal = { last: null, validation: [] };
    w.Swal = {
      mixin: () => ({ fire: () => {} }), isLoading: () => false, resetValidationMessage() {}, close() {},
      showValidationMessage: (m) => { swal.validation.push(m); },
      fire: (cfg) => { swal.last = cfg; w.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`; if (cfg.didOpen) cfg.didOpen(); return new Promise(() => {}); },
    };
    w.eval(SCRIPTS + '\n;window.E = E;');
    w.ContactPicker = () => ({ destroy() {}, focus() {} });
    w.CasePicker = () => ({ destroy() {}, focus() {} });
    return { w, calls, swal };
  }
  const wait = (w) => new Promise((r) => w.setTimeout(r, 20));
  const el = (w, id) => w.document.getElementById(id);
  const writes = (calls) => calls.filter((c) => c.method && c.method !== 'GET').map((c) => c.url);
  const REFUSED = `${UNSET}, so an appointment time cannot be checked`;

  async function newAppt(zone, when) {
    const ctx = boot(zone);
    ctx.w.newApptDialog({ caseFixed: { id: 9, label: 'Case 9', case_type: 'Bankruptcy' }, contactFixed: { id: 3, label: 'Jane' } });
    await wait(ctx.w);
    const sel = el(ctx.w, 'naTypeSelect');
    sel.value = 'ss'; sel.dispatchEvent(new ctx.w.Event('change'));
    el(ctx.w, 'naDate').value = when;
    ctx.out = await ctx.swal.last.preConfirm();
    return ctx;
  }
  async function newContact(zone, when) {
    const ctx = boot(zone);
    ctx.w.newContact();
    await wait(ctx.w);
    el(ctx.w, 'NCName').value = 'Test Person';
    el(ctx.w, 'NCPhone').value = '(555) 555-1212';
    el(ctx.w, 'NCApptOn').checked = true;
    const sel = el(ctx.w, 'NCApptTypeSel');
    sel.value = 'ss'; sel.dispatchEvent(new ctx.w.Event('change'));
    el(ctx.w, 'NCApptDate').value = when;
    ctx.out = await ctx.swal.last.preConfirm();
    return ctx;
  }
  const FUTURE = '2099-01-05T10:00', PAST = '2000-01-05T10:00';

  describe.each([
    ['the New Appointment dialog', newAppt, 'Please choose a future date.'],
    ['the New Contact dialog\'s first appointment', newContact, 'Please choose a future appointment date.'],
  ])('%s', (_name, open, pastWords) => {
    test('a firm with a zone, a future time: saved, nothing refused (what every firm with a zone has today)', async () => {
      for (const zone of ['America/Detroit', LA]) {
        const { out, calls, swal } = await open(zone, FUTURE);
        expect([zone, out === false, swal.validation]).toEqual([zone, false, []]);
        expect(calls.find((c) => c.url === '/api/appts').body.appt_date).toBe('2099-01-05 10:00:00');
      }
    });
    test('a firm with a zone, a past time: the same words as before, nothing written', async () => {
      const { out, calls, swal } = await open('America/Detroit', PAST);
      expect([out, swal.validation, writes(calls)]).toEqual([false, [pastWords], []]);
    });
    test('no zone: refused in words whatever the time — never saved unchecked', async () => {
      for (const when of [FUTURE, PAST]) {
        const { out, calls, swal } = await open(null, when);
        expect([when, out, swal.validation, writes(calls)]).toEqual([when, false, [REFUSED], []]);
      }
    });
  });
});

// ── scripts.js: Add Log ──────────────────────────────────────────────────────

describe('scripts.js Add Log and the log\'s "entered" time', () => {
  const open = async (w) => { w.__x.AddLogDialog('case', 'C9', () => { w.__done = true; }); await tick(); };

  test('with a zone: When is offered at firm-local now (unchanged)', async () => {
    const w = shell({ firmData: { firmTimezone: LA } });
    expect(w.__x.firmNowLocalInput()).toBe('2026-07-01T20:30');
    await open(w);
    expect([w.document.getElementById('addLogWhen').value, w.document.getElementById('addLogWhen').max]).toEqual(['2026-07-01T20:30', '2026-07-01T20:30']);
    expect(w.document.getElementById('addLogNoZone')).toBeNull();
  });

  test('no zone: no When at all, the dialog says why, and Log posts the note with no date', async () => {
    const w = shell({ firmData: { firmTimezone: null } });
    expect(w.__x.firmNowLocalInput()).toBe('');
    await open(w);
    expect(w.document.getElementById('addLogWhen')).toBeNull();
    expect(w.document.getElementById('addLogNoZone').textContent).toBe(`${UNSET}, so this note is logged as of now.`);
    expect(await w.__dialog.preConfirm()).toBe(false);                        // an empty note is still refused
    expect(w.__validation).toEqual(['Please add a log message']);
    w.document.getElementById('addLogText').value = 'Left a voicemail';
    await w.__dialog.preConfirm();
    expect(w.__posts).toEqual([{ url: '/api/log', method: 'POST', body: { type: 'note', link_type: 'case', link_id: 'C9', data: 'Left a voicemail' } }]);
    expect(w.__done).toBe(true);
  });

  const entry = { formatted_date: 'Jun 30, 2026', log_extra: { logged_at: AT } };
  test('entered-at, with a zone: firm time, as before', () => {
    const { logDateHtml, logEnteredCsv, firmParts } = shell({ firmData: { firmTimezone: LA } }).__x;
    expect(logDateHtml(entry)).toContain('>entered Jul 1, 2026, 8:30 PM</span>');
    expect(logEnteredCsv(entry)).toBe('2026-07-01 20:30');
    expect(firmParts(new Date(AT)).utc).toBeUndefined();
  });
  test('entered-at, no zone: UTC and it says UTC — on screen and in the CSV', () => {
    const { logDateHtml, logEnteredCsv, firmParts } = shell({ firmData: { firmTimezone: null } }).__x;
    expect(logDateHtml(entry)).toContain('>entered Jul 2, 2026, 3:30 AM UTC</span>');
    expect(logEnteredCsv(entry)).toBe('2026-07-02 03:30 UTC');
    expect(firmParts(new Date(AT))).toMatchObject({ year: '2026', month: '07', day: '02', hour: '03', minute: '30', utc: true });
    expect(firmParts(new Date(AT)).timeZoneName).toBeUndefined();   // parts are parts: the caller adds the word
  });
});

// ── index.html: the shell ────────────────────────────────────────────────────

describe('index.html', () => {
  test('loadFirmData keeps the server\'s zone, and keeps its null', async () => {
    const run = async (payload) => {
      const win = { firmData: { currentUser: null, firmTimezone: 'stale' } };
      // ycShellLogoApply: the header logo painter loadFirmData calls (tests/shellBrand.test.js)
      const ctx = { window: win, apiSend: async () => payload, ycShellLogoApply: () => {} };
      vm.createContext(ctx);
      vm.runInContext(fnSrc(SHELL, 'loadFirmData'), ctx);
      await vm.runInContext('loadFirmData()', ctx);
      return win.firmData.firmTimezone;
    };
    const me = { currentUser: { user: 6 } };
    expect(await run({ ...me, firmTimezone: LA })).toBe(LA);
    expect(await run({ ...me, firmTimezone: null })).toBeNull();
    expect(await run(me)).toBeNull();
    expect(await run({ ...me, firmTimezone: '' })).toBeNull();
  });

  const CLOCK = '<div class="hdr-clock" id="hdrClock" title="Firm local time" style="display:none"><span id="hdrClockText"></span></div>';
  const clock = (firmData) => {
    const w = shell({ firmData, body: CLOCK, extra: 'let firmClockTimer = null;\n' + fnSrc(SHELL, 'startFirmClock') + '\nwindow.__clock = startFirmClock; window.__timer = () => firmClockTimer;' });
    return w;
  };
  test('the header clock, with a zone: firm wall time, ticking (unchanged)', () => {
    const w = clock({ firmTimezone: LA });
    w.__clock();
    expect(w.document.getElementById('hdrClockText').innerHTML).toBe('<span class="hdr-clock-date">Wed, Jul 1 · </span>8:30 PM PDT');
    expect([w.document.getElementById('hdrClock').title, w.document.getElementById('hdrClock').style.display]).toEqual(['Firm local time', 'flex']);
    expect(w.__timer()).not.toBeNull();
    w.close();
  });
  test('the header clock, no zone: "Time zone not set", no clock, no timer — and a zone arriving later starts it', () => {
    const w = clock({ firmTimezone: null });
    w.__clock();
    const el = w.document.getElementById('hdrClock');
    expect(w.document.getElementById('hdrClockText').textContent).toBe('Time zone not set');
    expect(w.document.getElementById('hdrClockText').textContent).not.toMatch(/\d/);
    expect([el.title, el.style.display, w.__timer()]).toEqual([`${UNSET}. Set it in Settings (firm_timezone).`, 'flex', null]);
    w.firmData.firmTimezone = LA;
    w.__clock();
    expect(w.document.getElementById('hdrClockText').textContent).toBe('Wed, Jul 1 · 8:30 PM PDT');
    expect(el.title).toBe('Firm local time');
    w.firmData.firmTimezone = null;                 // and taken away again: the running timer is stopped
    w.__clock();
    expect([w.document.getElementById('hdrClockText').textContent, w.__timer()]).toEqual(['Time zone not set', null]);
    w.close();
  });

  const BADGES = '<span id="sbTasksBadge"></span><span id="hdrTasksBadge"></span>';
  const badge = async (firmData, browserZone) => {
    const w = shell({ firmData, browserZone, body: BADGES, extra: 'var user = { user: 6 };\n' + fnSrc(SHELL, 'tasksBadgeRefresh') + '\nwindow.__badge = tasksBadgeRefresh;' });
    // due July 1: due in every zone; due July 2: due only where it is already July 2
    w.__answers = { '/api/tasks': { data: [{ due: '2026-07-01' }, { due: '2026-07-02T00:00:00.000Z' }, { due: '2026-07-03' }, { due: null }] } };
    await w.__badge();
    return w.document.getElementById('sbTasksBadge');
  };
  test('the Tasks badge counts by the firm\'s day', async () => {
    expect((await badge({ firmTimezone: LA })).textContent).toBe('1');                    // July 1 there
    expect((await badge({ firmTimezone: 'Asia/Jerusalem' })).textContent).toBe('2');      // July 2 there
    expect((await badge({ firmTimezone: LA })).hasAttribute('title')).toBe(false);
  });
  test('the Tasks badge, no zone: the UTC day, and its title says so', async () => {
    const b = await badge({ firmTimezone: null });
    expect([b.textContent, b.title]).toEqual(['2', `${UNSET}: due today is counted by the UTC day`]);
    // the UTC day, not the browser's: in a browser still on July 1 the count is the same 2
    expect((await badge({ firmTimezone: null }, FAR_WEST)).textContent).toBe('2');
  });

  test('"the firm is closed until…": firm time, or UTC that says UTC', async () => {
    const ask = (firmData) => {
      const w = shell({ firmData, extra: 'let sendWhileClosedAsk = null;\n' + fnSrc(SHELL, 'confirmSendWhileClosed') + '\nwindow.__ask = confirmSendWhileClosed;' });
      w.__ask({ until: AT, closed_name: 'Independence Day' });
      return w.__fired[0].text;
    };
    expect(ask({ firmTimezone: LA })).toBe('It is closed for Independence Day until Wednesday 8:30 PM. Send this now anyway?');
    expect(ask({ firmTimezone: null })).toBe('It is closed for Independence Day until Thursday, 3:30 AM UTC. Send this now anyway?');
  });

  test('the reschedule dialog refuses a time it cannot check, and says which', () => {
    expect(SHELL).toContain('Swal.showValidationMessage(firmZone() ? "Please select a future date and time" : `${FIRM_ZONE_UNSET}, so a new time cannot be checked`);');
    expect(SHELL).toContain('if (whenDate(newDate) !== "future") {');
  });
});

// ── the panes (each stands on the shell's firm data alone) ───────────────────

/** Functions lifted from a pane into a bare context whose parent is `P`. */
function pane(file, names, { firmData, extra = '', globals = {} } = {}) {
  const src = read(file);
  const ctx = { P: firmData === undefined ? {} : { firmData }, console, Intl, ...globals };
  vm.createContext(ctx);
  vm.runInContext(FIX_DATE(AT) + extra + '\n' + names.map((n) => fnSrc(src, n)).join('\n') + `\nglobalThis.__f = { ${names.join(', ')} };`, ctx);
  return ctx;
}

describe('tasks.html — the status pills', () => {
  const boot = (firmTimezone, at = AT, browserZone = null) => {
    const src = read('tasks.html');
    const note = /<div id="tasksZoneNote"[^>]*>[^<]*<\/div>/.exec(src);
    if (!note) throw new Error('tasksZoneNote not found');
    const w = track(new JSDOM(`<!DOCTYPE html><body>${note[0]}</body>`, { url: 'https://app.4lsg.com/tasks.html', runScripts: 'dangerously' }).window);
    w.firmData = { firmTimezone };
    w.eval(FIX_DATE(at) + (browserZone ? BROWSER_ZONE(browserZone) : '') + ['firm', 'firmTodayISO', 'isDeferred', 'displayStatus', 'daysOverdue'].map((n) => fnSrc(src, n)).join('\n')
      + '\nwindow.__f = { firmTodayISO, displayStatus, isDeferred, daysOverdue };');
    return w;
  };
  const t = (o) => ({ status: 'Incomplete', ...o });

  test('with a zone: the firm\'s day decides, and the note stays hidden', () => {
    const w = boot(LA);
    expect(w.document.getElementById('tasksZoneNote').hidden).toBe(true);
    expect(w.__f.firmTodayISO()).toBe('2026-07-01');
    expect([w.__f.displayStatus(t({ due: '2026-07-01' })), w.__f.displayStatus(t({ due: '2026-07-02' })), w.__f.displayStatus(t({ due: '2026-06-30' }))]).toEqual(['Due Today', 'Pending', 'Overdue']);
    expect(w.__f.displayStatus(t({ due: '2026-07-09', start: '2026-07-02' }))).toBe('Scheduled');
    expect(w.document.getElementById('tasksZoneNote').hidden).toBe(true);
  });

  test('no zone: the UTC day, and the note above the table says so in words', () => {
    const w = boot(null);
    expect(w.__f.firmTodayISO()).toBe('2026-07-02');
    const note = w.document.getElementById('tasksZoneNote');
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe("This firm's time zone is not set: Overdue, Due Today and Scheduled are worked out by the UTC day until it is.");
    expect([w.__f.displayStatus(t({ due: '2026-07-01' })), w.__f.displayStatus(t({ due: '2026-07-02' }))]).toEqual(['Overdue', 'Due Today']);
    expect(w.__f.daysOverdue(t({ due: '2026-07-01' }))).toBe(1);
    // the UTC day, not this machine's: 22:30Z on July 1 is already July 2 east of UTC (03:30Z above is still July 1 west of it)
    expect(boot(null, '2026-07-01T22:30:00.000Z').__f.firmTodayISO()).toBe('2026-07-01');
    // and with the browser's zone pinned, so it holds on a UTC machine too: a browser still on July 1 (16:30 there)
    const west = boot(null, AT, FAR_WEST);
    expect([west.eval('new Date().getDate()'), west.eval("new Intl.DateTimeFormat('en-CA').format(new Date())")]).toEqual([1, '2026-07-01']);   // the pin works
    expect(west.__f.firmTodayISO()).toBe('2026-07-02');
    w.firmData.firmTimezone = LA;                   // set while the page is open: the next render hides the note
    expect([w.__f.firmTodayISO(), note.hidden]).toEqual(['2026-07-01', true]);
  });
});

describe('comms.html', () => {
  const NAMES = ['firmTz', 'fmt', 'firmToday', 'firmParts', 'firmLocalToIso', 'defaultSendAt', 'toggleLater', 'scheduleComposer'];
  const boot = (firmData) => {
    const errors = [];
    const ctx = pane('comms.html', NAMES, { firmData,
      extra: `const FIRM_ZONE_UNSET = ${JSON.stringify(UNSET)}; const state = { schedule: { min_ahead_ms: 600000, max_ahead_ms: 86400000 * 30 } };
        const __log = []; function paintLater(c) { __log.push('paint'); } function composerPayload() { __log.push('payload'); return { payload: {} }; }
        function composerBusy() { __log.push('busy'); } async function api() { __log.push('api'); return {}; } globalThis.__log = __log;`,
      globals: { composerError: (c, m) => errors.push(m) } });
    return { f: ctx.__f, errors, log: ctx.__log };
  };
  const composer = () => ({ later: false, sendAt: '', ui: { when: { value: '2026-07-04T09:00', focus() {} } } });

  test('the pane holds its own unset text, the same words as the shell\'s', () => {
    expect(read('comms.html')).toContain(`const FIRM_ZONE_UNSET = ${JSON.stringify(UNSET)};`);
    expect(SCRIPTS).toContain(`const FIRM_ZONE_UNSET = ${JSON.stringify(UNSET)};`);
  });

  test('a shown time: firm time; with no zone, UTC named in the text', () => {
    const o = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    expect(boot({ firmTimezone: LA }).f.fmt(new Date(AT), o)).toBe('Jul 1, 8:30 PM');
    expect(boot({ firmTimezone: null }).f.fmt(new Date(AT), o)).toBe('Jul 2, 3:30 AM UTC');
    expect(boot(undefined).f.fmt(new Date(AT), { month: 'short', day: 'numeric' })).toBe('Jul 2, UTC');
    expect([boot({ firmTimezone: LA }).f.firmTz(), boot({ firmTimezone: null }).f.firmTz(), boot(undefined).f.firmTz()]).toEqual([LA, null, null]);
  });

  test('a new task\'s default due day: the firm\'s, or the UTC day', () => {
    expect([boot({ firmTimezone: LA }).f.firmToday(), boot({ firmTimezone: null }).f.firmToday()]).toEqual(['2026-07-01', '2026-07-02']);
  });

  test('Send later, with a zone: opens on the next full hour in firm time', () => {
    const { f, errors, log } = boot({ firmTimezone: LA });
    const c = composer();
    f.toggleLater(c);
    expect([c.later, c.sendAt, errors, log]).toEqual([true, '2026-07-01T22:00', [], ['paint']]);
    expect(f.firmLocalToIso('2026-07-04T09:00')).toBe('2026-07-04T16:00:00.000Z');
  });

  test('Send later, no zone: it does not open and says why; it can still be closed', () => {
    const { f, errors, log } = boot({ firmTimezone: null });
    const c = composer();
    f.toggleLater(c);
    expect([c.later, c.sendAt, errors, log]).toEqual([false, '', [`${UNSET}, so an email cannot be scheduled.`], []]);
    c.later = true;                                 // opened while a zone was set, then the zone went
    f.toggleLater(c);
    expect([c.later, errors.length]).toEqual([false, 1]);
  });

  test('Schedule, no zone: refused in words before any time is worked out or anything is sent', async () => {
    const { f, errors, log } = boot({ firmTimezone: null });
    await f.scheduleComposer(composer());
    expect(errors).toEqual([`${UNSET}, so an email cannot be scheduled.`]);
    expect(log).toEqual(['payload']);
    const set = boot({ firmTimezone: LA });
    await set.f.scheduleComposer(composer()).catch(() => {});   // past the checks it needs the whole pane; reaching "busy" is the point
    expect([set.errors.filter((e) => /time zone/.test(e)), set.log.slice(0, 2)]).toEqual([[], ['payload', 'busy']]);
  });

  test('the Send later hint names the zone, or says it is not set', () => {
    expect(read('comms.html')).toContain("`Firm time (${firmTz() || 'not set'}) — at least");
  });
});

describe('ctaManager.html', () => {
  const boot = (firmData) => pane('ctaManager.html', ['toDate', 'firmTz', 'zoneOpts', 'fmtFirm', 'firmNaive'], { firmData }).__f;
  test('with a zone: firm time (unchanged)', () => {
    const f = boot({ firmTimezone: LA });
    expect(f.fmtFirm(AT)).toBe('Jul 1, 2026, 8:30 PM PDT');
    expect(f.fmtFirm(AT, true)).toBe('Jul 1, 8:30 PM');
    // "this year" is judged in firm time: 03:00Z on New Year's Day is still last year there, so the year shows
    expect(f.fmtFirm('2026-01-01T03:00:00.000Z', true)).toBe('Dec 31, 2025, 7:00 PM');
    expect(f.firmNaive(AT)).toBe('2026-07-01T20:30');
    expect(JSON.parse(JSON.stringify(f.zoneOpts({ year: 'numeric' })))).toEqual({ timeZone: LA, year: 'numeric' });
  });
  test('no zone: shown times are UTC and say so; no wall-clock value is offered for the expiry field', () => {
    for (const f of [boot({ firmTimezone: null }), boot(undefined), boot({})]) {
      expect(f.fmtFirm(AT)).toBe('Jul 2, 2026, 3:30 AM UTC');
      expect(f.fmtFirm(AT, true)).toBe('Jul 2, 3:30 AM UTC');
      expect(f.firmNaive(AT)).toBe('');
      expect(f.firmTz()).toBeNull();
    }
  });
  test('both hints name the zone, or say it is not set', () => {
    const src = read('ctaManager.html');
    expect(src).toContain("Naive date-times are read as firm time (${esc(firmTz() || 'not set')}), whatever");
    expect(src).toContain("Read as firm time (${esc(firmTz() || 'not set')}), whatever");
  });
});

describe('communicate.html — the When of a logged call, text or email', () => {
  const boot = (firmData, answer) => {
    const el = { dataset: {}, value: 'x', max: 'x', disabled: null, title: null };
    const fired = [];
    const ctx = pane('communicate.html', ['firmNowLocal', 'resetCallWhen', 'askLoggedWhen'], { firmData,
      extra: `const FIRM_ZONE_UNSET = ${JSON.stringify(UNSET)};`,
      globals: { E: () => el, Swal: { fire: async (o) => { fired.push(o); return answer; } } } });
    return { f: ctx.__f, el, fired };
  };
  test('the pane\'s unset text is the shell\'s', () => {
    expect(read('communicate.html')).toContain(`const FIRM_ZONE_UNSET = ${JSON.stringify(UNSET)};`);
  });
  test('with a zone: firm-local now, the field live (unchanged)', async () => {
    const { f, el, fired } = boot({ firmTimezone: LA }, { isConfirmed: true, value: '2026-06-30T10:00' });
    expect(f.firmNowLocal()).toBe('2026-07-01T20:30');
    f.resetCallWhen();
    expect([el.value, el.max, el.disabled, el.title]).toEqual(['2026-07-01T20:30', '2026-07-01T20:30', false, '']);
    expect(await f.askLoggedWhen()).toBe('2026-06-30T10:00');
    expect(fired[0]).toMatchObject({ input: 'datetime-local', inputValue: '2026-07-01T20:30', inputAttributes: { max: '2026-07-01T20:30' } });
  });
  test('no zone: no When — the call field is off and says why', () => {
    const { f, el } = boot({ firmTimezone: null });
    expect(f.firmNowLocal()).toBe('');
    f.resetCallWhen();
    expect([el.value, el.max, el.disabled, el.title]).toEqual(['', '', true, `${UNSET}, so the call is logged as of now`]);
    expect(el.dataset.touched).toBeUndefined();     // untouched = "now": no date is sent
  });
  test('no zone: Log Without Sending asks nothing about time — it says it is logged as of now (null), or is cancelled', async () => {
    const yes = boot({ firmTimezone: null }, { isConfirmed: true });
    expect(await yes.f.askLoggedWhen()).toBeNull();
    expect(yes.fired).toHaveLength(1);
    expect(yes.fired[0].text).toBe(`${UNSET}, so this is logged as of now.`);
    expect(yes.fired[0].input).toBeUndefined();
    expect(await boot(undefined, { isConfirmed: false }).f.askLoggedWhen()).toBeUndefined();
  });
});

describe('the form hosts', () => {
  test('contact-form.html consent history: firm time, or UTC that says UTC', () => {
    const run = (P) => {
      const ctx = { P, Intl };
      vm.createContext(ctx);
      vm.runInContext(fnSrc(read('forms/contact-form.html'), 'fmtFirmTime') + '\nglobalThis.__f = fmtFirmTime;', ctx);
      return ctx.__f('2026-10-30T12:00:00.000Z');
    };
    expect(run({ firmData: { firmTimezone: LA } })).toBe('Oct 30, 2026, 5:00 AM');
    expect(run({ firmData: { firmTimezone: null } })).toBe('Oct 30, 2026, 12:00 PM UTC');
    expect(run({})).toBe('Oct 30, 2026, 12:00 PM UTC');
    expect(run({ get firmData() { throw new Error('cross-origin'); } })).toBe('Oct 30, 2026, 12:00 PM UTC');
  });
  test('liveHost.html relays the server\'s zone or null to the form it hosts', () => {
    expect(read('forms/liveHost.html')).toMatch(/firmTimezone: \(data && data\.firmTimezone\) \|\| null\s/);
  });
  test('streak.html: a new board\'s zone starts as the browser\'s own, or empty', () => {
    expect(read('streak.html')).toContain("const tzGuess = Intl.DateTimeFormat().resolvedOptions().timeZone || '';");
  });
});
