/**
 * Availability Manager → The firm: the page's own script in jsdom, its calls
 * answered by the real closedDaysService over a fake settings table (saving is
 * its validation and a rewrite of that table; the SQL is closedDays.mysql's).
 */
'use strict';
process.env.FIRM_TIMEZONE = 'America/Detroit';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { DateTime } = require('luxon');
const { FIRM } = require('./helpers/closedDayRules');
const { hebcalFake } = require('./helpers/hebcalFake');
const firmConfig = require('../lib/firmConfig');
const service = require('../services/closedDaysService');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'availabilitymanager.html'), 'utf8');

const realFetch = global.fetch;
let settings, db, calls, hebcal, can, refuse, dom, D;
const until = async (fn, what = String(fn)) => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('never: ' + what); };
beforeEach(() => {
  jest.useFakeTimers({ now: DateTime.fromISO('2026-12-24T12:00', { zone: 'America/Detroit' }).toMillis(), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance'] });
  settings = { firm_closed_days: JSON.stringify(FIRM), firm_address: '["1 Main St","Southfield, MI 48075"]' };
  db = { query: async (_s, p = []) => [Object.entries(settings).filter(([k]) => !Array.isArray(p[0]) || p[0].includes(k)).map(([key, value]) => ({ key, value }))] };
  calls = []; can = true; refuse = null;
  hebcal = hebcalFake(); global.fetch = hebcal.fetch;
  service._reset(); firmConfig._test({ resetCache: true, db });
});
afterEach(() => { if (dom) dom.window.close(); dom = null; global.fetch = realFetch; jest.useRealTimers(); });
afterAll(() => firmConfig._test({ db: null, resetCache: true }));

async function apiSend(url, method, body) {
  calls.push([method, url, body && JSON.parse(JSON.stringify(body))]);
  if (!url.startsWith('/api/closed-days')) return url.includes('providers') ? { providers: [] } : { rows: [], data: [] };
  await firmConfig.ensureLoaded();
  try {
    if (refuse && refuse[0] === method) throw refuse[1];
    let out;
    if (method === 'GET') out = await service.view(db);
    else out = await service.view(db, { draft: body.list, rule: body.rule });
    if (method === 'PUT') {
      const l = body.list;
      Object.assign(settings, { firm_closed_days: JSON.stringify(l.rules), firm_hours: JSON.stringify(l.hours), firm_night: JSON.stringify(l.night), firm_calendars: JSON.stringify(l.calendars), shabbos_lead_min: String(l.before), shabbos_end_min: String(l.after) });
      out = await service.view(db);
    }
    return JSON.parse(JSON.stringify({ status: 'success', can_edit: can, ...out }));
  } catch (e) { throw Object.assign(new Error(e.message), { status: e.httpStatus || e.status }); }
}
async function open() {
  const errors = [];
  const { VirtualConsole } = require('jsdom');
  const vc = new VirtualConsole(); vc.on('jsdomError', (e) => errors.push(e.message));
  dom = new JSDOM(HTML, { url: 'https://app.example/availabilitymanager.html', runScripts: 'dangerously', virtualConsole: vc, beforeParse(w) { w.apiSend = apiSend; } });
  D = dom.window.document;
  await until(() => !$('fd-body').hidden || $('fd-msg').textContent, 'the page to load');
  expect(errors).toEqual([]);
}
const $ = (id) => D.getElementById(id);
const fire = (el, type) => el.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
const put = (el, v, type = 'change') => { el.value = v; fire(el, type); };
const tick = (el, on) => { if (el.checked !== on) el.click(); };
const rows = () => [...$('fd-rows').querySelectorAll('tr')].map((tr) => [...tr.children].slice(0, 4).map((td) => td.textContent.replace(/\s+/g, ' ').trim()));
const day = (s) => D.querySelector(`[data-day="${s}"]`);
const bar = () => ($('fd-bar').hidden ? null : $('fd-diff').textContent.replace(/\s+/g, ' '));
const previews = () => calls.filter(([m, u, b]) => m === 'POST' && !b.rule).length;
const puts = () => calls.filter(([m]) => m === 'PUT');

test('shows the list, the hours, the year and the calendar; nothing to save', async () => {
  await open();
  expect(rows()).toEqual([['Shabbos closed', 'Every Saturday', 'Follows sunset', 'Sat, Dec 26'], ['Yom Tov closed', 'Every day of Yom Tov', 'Follows sunset', 'Thu, Apr 22'], ['Christmas quiet', 'December 25', 'All day', 'Fri, Dec 25']]);
  expect([$('fd-before').value, $('fd-after').value, $('fd-place').textContent, $('fd-sunnext').textContent]).toEqual(['40', '72', ' (ZIP 48075, from the firm\'s address)', 'Next: Fri, Dec 25 at 4:20 PM.']);
  expect([day('2026-12-26').className, day('2026-12-25').className, day('2026-12-28').className].map((c) => c.split(/\s+/).filter(Boolean))).toEqual([['d', 'closed'], ['d', 'quiet', 'eve'], ['d']]);
  expect($('fd-hours').querySelectorAll('input[type=time]').length).toBe(10);
  expect($('fd-calendars').querySelector('input').disabled).toBe(true);        // Yom Tov uses it
  expect(bar()).toBe(null);
});
test('the day popup says why, and what the hours are', async () => {
  await open();
  const text = (s) => { day(s).click(); return $('fd-pop').textContent; };
  expect(text('2026-12-26')).toMatch(/Saturday, December 26, 2026Shabbos: closed since 4:20 PM the day before, until 6:12 PM\.Edit Shabbos/);
  expect(text('2026-12-25')).toMatch(/Christmas: quiet all day.*open 9:00 AM to 4:20 PM\.Shabbos begins at 4:20 PM\.Edit Christmas/);
  expect(text('2026-12-29')).toMatch(/open 9:00 AM to 6:00 PM\.Everything goes out\.Add this day/);
  D.body.click();
  expect($('fd-pop').hidden).toBe(true);
});
test('a day is added, previewed, and stored only by Save', async () => {
  await open();
  $('fd-new').click();
  $('fd-f-name').value = 'Chol Hamoed';
  put($('fd-f-type'), 'calendar:jewish');
  $('fd-ok').click();
  expect($('fd-err').textContent).toBe('Pick at least one holiday.');
  tick([...$('fd-when').querySelectorAll('input')].find((i) => i.value === 'Chol Hamoed Pesach'), true);
  fire($('fd-when'), 'input');
  await until(() => $('fd-next').textContent, 'the next dates');
  expect($('fd-next').textContent).toBe('Next: Sat, Apr 24, Sun, Apr 25, Mon, Apr 26.');
  $('fd-ok').click();
  await until(() => rows().length === 4);
  expect(rows()[3].slice(0, 2)).toEqual(['Chol Hamoed quiet', 'Chol Hamoed Pesach']);
  expect(puts()).toEqual([]);
  $('fd-save').click();
  await until(() => bar() === null);
  expect(puts().length).toBe(1);
  expect(puts()[0][2]).toMatchObject({ stamp: expect.any(String), list: { rules: [...FIRM, { id: 'chol_hamoed', name: 'Chol Hamoed', effect: 'quiet', when: { type: 'calendar', calendar: 'jewish', days: ['Chol Hamoed Pesach'] } }] } });
  expect(JSON.parse(settings.firm_closed_days)).toHaveLength(4);
});
test('editing a day keeps what was not touched; set hours are marked as set', async () => {
  await open();
  D.querySelector('[data-edit="0"]').click();
  expect([$('fd-title').textContent, $('fd-f-hours').value, $('fd-fixed').hidden]).toEqual(['Edit Shabbos', 'sun', true]);
  // jsdom ignores !important: that this rule beats .grid2's display was measured in Chrome.
  expect(HTML).toMatch(/^  \[hidden\] \{ display: none !important; \}/m);
  const n = previews(); $('fd-ok').click(); await until(() => previews() > n && !$('fd-backdrop').classList.contains('open'));
  expect(bar()).toBe(null);
  D.querySelector('[data-edit="0"]').click();
  put($('fd-f-hours'), 'fixed', 'input'); expect($('fd-fixed').hidden).toBe(false); $('fd-f-eve').value = '16:00'; $('fd-f-end').value = '20:00';
  $('fd-ok').click();
  await until(() => rows()[0][2] !== 'Follows sunset');
  expect(rows()[0][2]).toBe('4:00 PM the day before to 8:00 PM');
  $('fd-save').click(); await until(() => bar() === null);
  expect(JSON.parse(settings.firm_closed_days)[0]).toEqual({ ...FIRM[0], eve: '16:00', end: '20:00', fixed: true });
});
test('the night: shown, changed, turned off; a time that makes no sense is said', async () => {
  await open();
  const see = () => [$('fd-night').checked, $('fd-nighthours').hidden, $('fd-dusk').value, $('fd-dawn').value];
  expect(see()).toEqual([true, false, '21:00', '08:00']);
  put($('fd-dusk'), '22:00');
  await until(() => bar() !== null);
  put($('fd-dawn'), '13:00');
  await until(() => /must end in the morning/.test(D.body.textContent));
  put($('fd-dawn'), '07:30');
  await until(() => !/must end in the morning/.test(D.body.textContent));
  $('fd-save').click(); await until(() => bar() === null);
  expect(JSON.parse(settings.firm_night)).toEqual(['22:00', '07:30']);
  $('fd-night').checked = false; fire($('fd-night'), 'change');
  await until(() => bar() !== null && $('fd-nighthours').hidden);
  expect(see().slice(0, 2)).toEqual([false, true]);
  $('fd-save').click(); await until(() => bar() === null);
  expect(settings.firm_night).toBe('[]');
});
test('removing Shabbos says how many days open before anything is saved; Undo puts it back', async () => {
  await open();
  D.querySelector('[data-remove="0"]').click();
  await until(() => rows().length === 2 && /no longer/.test(bar() || ''));
  expect(bar()).toMatch(/^Not saved yet\. In the coming year: 48 days will no longer be closed or quiet\./);
  $('fd-undo').click();
  expect([rows().length, bar(), puts().length]).toEqual([3, null, 0]);
});
test('hours: a day turned off, a time changed, a time that makes no sense', async () => {
  await open();
  tick(D.querySelector('[data-open="1"]'), false);
  await until(() => previews() === 1);
  put(D.querySelector('[data-hour="2,0"]'), '10:00');
  await until(() => previews() === 2);
  put(D.querySelector('[data-hour="3,1"]'), '08:00');
  await until(() => /closes before it opens/.test(bar() || ''));
  expect($('fd-save').disabled).toBe(true);
  put(D.querySelector('[data-hour="3,1"]'), '17:00');
  await until(() => !$('fd-save').disabled);
  $('fd-save').click(); await until(() => bar() === null);
  expect(JSON.parse(settings.firm_hours).slice(0, 4)).toEqual([null, null, ['10:00', '18:00'], ['09:00', '17:00']]);
});
test('a save that did not reach the server can be tried again; one refused cannot, and Undo fetches the list as it is now', async () => {
  await open();
  put($('fd-before'), '18');
  await until(() => previews() === 1 && !$('fd-save').disabled);
  refuse = ['PUT', Object.assign(new Error('Timed out'), { status: 0 })];
  $('fd-save').click();
  await until(() => /Timed out/.test(bar()));
  expect($('fd-save').disabled).toBe(false);
  refuse = ['PUT', Object.assign(new Error('Somebody else changed this list'), { status: 409 })];
  $('fd-save').click();
  await until(() => /Somebody else/.test(bar()));
  expect($('fd-save').disabled).toBe(true);
  refuse = null; settings.shabbos_lead_min = '25';
  $('fd-undo').click();
  await until(() => $('fd-before').value === '25');
  expect(bar()).toBe(null);
});
test('someone who may not change it sees everything and can change nothing', async () => {
  can = false; await open();
  expect(rows()).toHaveLength(3);
  expect($('fd-new').hidden).toBe(true);
  expect($('p-firm').querySelectorAll('#fd-hours input:not([disabled]), #fd-sunset input:not([disabled]), #fd-calendars input:not([disabled]), [data-edit], [data-remove]')).toHaveLength(0);
  day('2026-12-26').click();
  expect($('fd-pop').querySelector('button')).toBe(null);
  expect($('fd-msg').textContent).toMatch(/needs permission/);
});
test('a stored list nobody can read is said, and the last good copy can be saved over it', async () => {
  settings.firm_closed_days = '[{'; settings.firm_closed_days_last_good = JSON.stringify(FIRM);
  await open();
  expect($('fd-msg').textContent).toMatch(/cannot be read.*last good copy/);
  expect(bar()).toMatch(/Not saved yet/);
  $('fd-save').click(); await until(() => bar() === null);
  expect(JSON.parse(settings.firm_closed_days)).toEqual(FIRM);
});
test('a broken list with no copy: nothing to save until a day is put in', async () => {
  settings.firm_closed_days = '[{';
  await open();
  expect($('fd-msg').textContent).toMatch(/Put the days in again/);
  expect(bar()).toBe(null);
});
test('a quote in a name cannot leave its attribute', async () => {
  settings.firm_closed_days = JSON.stringify([{ ...FIRM[2], name: 'A" onmouseover="window.PWN=1\' x=\'' }]);
  await open();
  expect([day('2026-12-25').getAttribute('onmouseover'), day('2026-12-25').getAttribute('aria-label')]).toEqual([null, 'Fri, Dec 25, quiet, A" onmouseover="window.PWN=1\' x=\'']);
});
test('a name is text, never markup', async () => {
  settings.firm_closed_days = JSON.stringify([{ ...FIRM[2], name: '<img src=x onerror=alert(1)>' }]);
  await open();
  day('2026-12-25').click();
  expect(D.querySelectorAll('#p-firm img, #fd-pop img')).toHaveLength(0);
  expect(day('2026-12-25').getAttribute('aria-label')).toBe('Fri, Dec 25, quiet, <img src=x onerror=alert(1)>');
});
test('the two tabs', async () => {
  await open();
  $('t-people').click();
  expect([$('p-firm').hidden, $('p-people').hidden, $('t-people').getAttribute('aria-selected')]).toEqual([true, false, 'true']);
});
