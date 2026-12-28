/**
 * tests/apptRowEscape.test.js
 *
 * Text typed by the public on a booking page is TEXT on the staff pages.
 *
 * POST /api/book/:slug stores the visitor's note in appts.appt_note and, for a
 * new contact, the first and last name. The appointment tables of
 * public/case.html (putAppts) and public/contact.html (putAppt) wrote every
 * value of a row into row.innerHTML as it came, so a note or a name holding
 * markup became elements in a staff session, and a status or date holding a
 * quote ended the onclick argument it was written into.
 *
 * What is pinned here:
 *   - each page is BOOTED for real in jsdom (the harness of
 *     tests/caseUi.sync.test.js / tests/contactUi.sync.test.js: the shipped
 *     scripts.js and the page's own inline blocks in ONE eval, a stub shell on
 *     window), so the builder under test and escText / escAttr are the shipped
 *     ones — nothing of the page is mocked;
 *   - a row whose every value is markup renders no element from it: each cell's
 *     textContent is the raw value, and nothing ran;
 *   - the action buttons are CLICKED (an inline handler is only proven by
 *     dispatching on the rendered control): the shell's apptUpdate / showAppt
 *     get the raw value as one string argument, for a markup value and for a
 *     value written to break out of a JS string;
 *   - an ordinary row renders the cells it always did, and its buttons pass the
 *     arguments they always did;
 *   - the public door refuses a first or last name holding < or > the way it
 *     refuses a missing name (400 missing_name), before any read of the
 *     database, and makes no contact and no appointment. The route harness is
 *     that of tests/leadsL1b.booking.test.js.
 *
 * `window.P = window` below: scripts.js declares `const P = window.parent`, and
 * an inline handler resolves names in the GLOBAL scope, which a `const` made
 * inside window.eval never reaches (the lexical-scope note in
 * tests/caseUi.sync.test.js). In the browser the two share one global lexical
 * environment; here the handler finds the same object as a window property.
 *
 * Run:  npx jest tests/apptRowEscape.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'appt-row-escape-test-secret';

const fs   = require('fs');
const path = require('path');
const express = require('express');
const { DateTime } = require('luxon');
const { JSDOM } = require('jsdom');
const bcPolyfill = require('./helpers/bcPolyfill');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/apptService', () => ({
  createAppt: jest.fn(async () => ({ appt_id: 9001 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/intakeService', () => ({
  findIntakeCase: jest.fn(async () => null),
  intakeCase: jest.fn(async () => ({ outcome: 'created', case_id: 'NEWCASE1', case_relate_id: 5 })),
}));
jest.mock('../services/contactService', () => ({
  ...jest.requireActual('../services/contactService'),
  createContact: jest.fn(async () => ({ contact_id: 501 })),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const ROOT    = path.join(__dirname, '..');
const CASE_HTML    = fs.readFileSync(path.join(ROOT, 'public/case.html'), 'utf8');
const CONTACT_HTML = fs.readFileSync(path.join(ROOT, 'public/contact.html'), 'utf8');
const YCSYNC  = fs.readFileSync(path.join(ROOT, 'public/js/yc-sync.js'), 'utf8');
const SCRIPTS = fs.readFileSync(path.join(ROOT, 'public/scripts.js'), 'utf8');

const DOMS = [];
const TEARDOWNS = [];
afterEach(() => {
  TEARDOWNS.splice(0).forEach(fn => fn());
  bcPolyfill.reset();
  DOMS.splice(0).forEach(d => { try { d.window.close(); } catch (_) { /* noop */ } });
});

const tick = (w, ms) => new Promise(r => w.setTimeout(r, ms));

// Markup, in the two shapes the bug report names, and a value written to end a
// single-quoted JS string inside the onclick attribute.
const MARKUP = '<img src=x onerror="window.__pwn=1">"><script>window.__pwn=1</script>&amp;';
const BREAKOUT = "x');window.__pwn=2;('";

const CASE_ID = 'AAAAAAAA';
const CLIENT_ID = '1001';

/** Boot one of the two pages in jsdom against a stub shell, with `appts` as its appointment rows. */
async function boot(page, appts) {
  const isCase = page === 'case';
  const HTML = isCase ? CASE_HTML : CONTACT_HTML;
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: isCase ? `https://app.4lsg.com/case.html?caseID=${CASE_ID}`
                : `https://app.4lsg.com/contact.html?clientID=${CLIENT_ID}`,
    runScripts: 'dangerously',
  });
  DOMS.push(dom);
  const { window } = dom;
  Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => false });

  const casePayload = {
    case: { case_id: CASE_ID, case_stage: 'Open', case_status: 'New', case_rec: 'N/A',
            case_source: 'Referral', case_notes: '', case_alerts: '', case_caption: '',
            case_type: 'Bankruptcy', case_subtype: 'Ch. 7', case_number: '', case_number_full: '' },
    clients: [{ contact_id: 1001, contact_name: 'Ann Applebaum', contact_phone: '2485550001', relate_type: 'Primary' }],
    appts, log: [],
  };
  const contactPayload = {
    contact: { contact_id: 1001, contact_fname: 'Ann', contact_lname: 'Applebaum',
               contact_phone: '2485550001', contact_email: 'ann@example.com' },
    phones: [{ id: 1, phone: '2485550001', is_primary: 1 }],
    emails: [], addresses: [], cases: [], appts, log: [],
  };

  const apiSend = async (url, method, params) => {
    let data;
    if (url === `/api/cases/${CASE_ID}/pipeline`) {
      data = { template: { id: 1, name: 'Intake', role: 'intake' },
               stages: [{ stage_key: 'consult', internal_label: 'Consult', client_label: 'Booked' }],
               history: [], current: null };
    } else if (/^\/api\/cases\/[^/]+$/.test(url) && method === 'GET') {
      data = params && params.include === 'appts' ? { appts } : casePayload;
    } else if (/^\/api\/contacts\/\d+$/.test(url) && method === 'GET') {
      data = contactPayload;
    } else if (url === '/api/log') {
      data = { entries: [], total: 0 };
    } else if (url === '/api/events') {
      data = { data: [] };
    } else if (url === '/api/contact-relations') {
      data = { relations: [] };
    } else {
      data = { status: 'success' };
    }
    window.setTimeout(() => {
      try { window.YC && window.YC._sniff(method, url, data); } catch (_) { /* noop */ }
    }, 0);
    return data;
  };

  // The shell, as the page sees it (window.parent is the window itself here).
  const shellCalls = [];
  window.P = window;                       // see the header
  window.apiSend  = apiSend;
  window.apptUpdate = (...a) => { shellCalls.push(['apptUpdate', ...a]); };
  window.showAppt   = (...a) => { shellCalls.push(['showAppt', ...a]); };
  window.firmData = { users: [], phoneLines: [], emailFrom: [],
                      settings: { case_types: { Bankruptcy: ['Ch. 7', 'Ch. 13'] },
                                  lead_sources: ['Referral', 'Google'] },
                      currentUser: { user: 6 }, firmTimezone: 'America/Detroit' };
  window.limit    = 100;
  window.addFile  = () => {};
  window.Swal = {
    mixin: () => ({ fire: () => {} }),
    fire: async () => ({ isConfirmed: false }),
    close: () => {}, showLoading: () => {}, update: () => {},
    showValidationMessage: () => {}, resetValidationMessage: () => {},
    getConfirmButton: () => null, isLoading: () => false,
    stopTimer: () => {}, resumeTimer: () => {},
  };

  TEARDOWNS.push(bcPolyfill.install(window));
  window.eval(YCSYNC);

  const noComments = HTML.replace(/<!--[\s\S]*?-->/g, '');
  window.document.body.innerHTML = noComments.replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...noComments.matchAll(
    /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  // The same fences as the two sync harnesses: another block means this boot is stale.
  expect(inline.length).toBe(isCase ? 7 : 2);

  const errors = [];
  window.addEventListener('error', e => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));

  window.eval([SCRIPTS, ...inline].join('\n;\n'));
  await tick(window, 60);

  const table = window.document.getElementById('apptsTable');
  const rows = [...table.rows].slice(1);   // row 0 is the header
  return { window, table, rows, shellCalls, errors };
}

const cellText = row => [...row.cells].map(c => c.textContent);
const buttonsOf = row => [...row.cells[row.cells.length - 1].querySelectorAll('button')];
function click(window, el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

/** A row whose every value is `v`. */
const hostile = v => ({
  appt_id: v, appt_type: v, format_date: v, time: v, appt_length: v, appt_status: v,
  appt_note: v, contact_name: v, appt_client_id: 77, appt_case_id: v, appt_datetime_local: v,
});
const ORDINARY = {
  appt_id: 4321, appt_type: 'Free Consult', format_date: 'Jan. 2, 2030', time: '10:00 AM',
  appt_length: 15, appt_status: 'Scheduled', appt_note: "Tom & Ann O'Neil - call first",
  contact_name: 'Ann Applebaum', appt_client_id: 1001, appt_case_id: 'AAAAAAAA',
  appt_datetime_local: '2030-01-02T10:00',
};

const PAGES = [
  // cells: the data cells of a row, left to right, before the Action cell
  { page: 'case',    cells: ['appt_id', 'appt_type', 'format_date', 'time', 'appt_length', 'appt_status', 'appt_note', 'contact_name', 'appt_case_id'] },
  { page: 'contact', cells: ['appt_id', 'appt_type', 'format_date', 'time', 'appt_length', 'appt_status', 'appt_note'] },
];

describe.each(PAGES)('$page.html — the appointment table writes stored values as text', ({ page, cells }) => {
  test('a row whose every value is markup: each cell shows the raw value, and no element is made of it', async () => {
    const { window, table, rows, errors } = await boot(page, [hostile(MARKUP)]);
    expect(rows.length).toBe(1);
    const row = rows[0];
    expect(row.cells.length).toBe(cells.length + 1);
    expect(cellText(row).slice(0, cells.length)).toEqual(cells.map(() => MARKUP));
    // each data cell holds text only (the id cell: its one link, holding text only)
    [...row.cells].slice(0, cells.length).forEach((td, i) => {
      const holder = i === 0 ? td.firstElementChild : td;
      expect([cells[i], holder.children.length]).toEqual([cells[i], 0]);
    });
    expect(row.cells[0].children.length).toBe(1);
    expect(row.cells[0].firstElementChild.tagName).toBe('A');
    expect(table.querySelectorAll('img, script').length).toBe(0);
    // the Action cell is the four buttons, each with its one icon, and nothing else
    const action = row.cells[cells.length];
    expect([...action.children].map(e => e.tagName)).toEqual(['BUTTON', 'BUTTON', 'BUTTON', 'BUTTON']);
    expect(action.querySelectorAll('*').length).toBe(8);
    expect(window.__pwn).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test.each([['markup', MARKUP], ['a JS-string breakout', BREAKOUT]])(
    'a row whose every value is %s: each button hands the shell the raw value as one argument, and nothing else runs',
    async (_name, v) => {
      const { window, rows, shellCalls, errors } = await boot(page, [hostile(v)]);
      const row = rows[0];
      expect(cellText(row).slice(0, cells.length)).toEqual(cells.map(() => v));
      const btns = buttonsOf(row);
      expect(btns.map(b => b.textContent.trim())).toEqual(['Attended', 'No Show', 'Cancel', 'Reschedule']);
      btns.forEach(b => click(window, b));
      click(window, row.cells[0].querySelector('a'));
      const refresh = window.refreshAppts;
      expect(typeof refresh).toBe('function');
      expect(shellCalls).toEqual([
        ['apptUpdate', NaN, 'Attended', null, refresh, v],
        ['apptUpdate', NaN, 'No Show', null, refresh, v],
        ['apptUpdate', NaN, 'Cancel', `${v} at ${v}`, refresh, v],
        ['apptUpdate', NaN, 'Reschedule', v, refresh, v],
        ['showAppt', NaN],
      ]);
      expect(window.__pwn).toBeUndefined();
      expect(errors).toEqual([]);
    });

  test('an ordinary row renders the cells it always did, and its buttons pass what they always passed', async () => {
    const { window, rows, shellCalls, errors } = await boot(page, [ORDINARY]);
    const row = rows[0];
    const want = {
      appt_id: '<a href="#" onclick="P.showAppt(4321)">4321</a>',
      appt_type: 'Free Consult', format_date: 'Jan. 2, 2030', time: '10:00 AM', appt_length: '15',
      appt_status: 'Scheduled', appt_note: "Tom &amp; Ann O'Neil - call first",
      contact_name: 'Ann Applebaum', appt_case_id: 'AAAAAAAA',
    };
    expect([...row.cells].slice(0, cells.length).map(c => c.innerHTML)).toEqual(cells.map(k => want[k]));
    expect(cellText(row).slice(0, cells.length)).toEqual(cells.map(k => String(ORDINARY[k])));
    const btns = buttonsOf(row);
    expect(btns.map(b => b.innerHTML)).toEqual([
      '<i class="fa-solid fa-user-check"></i> Attended',
      '<i class="fa-solid fa-user-xmark"></i> No Show',
      '<i class="fa-solid fa-calendar-xmark"></i> Cancel',
      '<i class="fa-solid fa-user-clock"></i> Reschedule',
    ]);
    btns.forEach(b => click(window, b));
    click(window, row.cells[0].querySelector('a'));
    const refresh = window.refreshAppts;
    expect(shellCalls).toEqual([
      ['apptUpdate', 4321, 'Attended', null, refresh, 'Scheduled'],
      ['apptUpdate', 4321, 'No Show', null, refresh, 'Scheduled'],
      ['apptUpdate', 4321, 'Cancel', 'Jan. 2, 2030 at 10:00 AM', refresh, 'Scheduled'],
      ['apptUpdate', 4321, 'Reschedule', '2030-01-02T10:00', refresh, 'Scheduled'],
      ['showAppt', 4321],
    ]);
    expect(errors).toEqual([]);
  });

  test('the button matching the current status is still left out', async () => {
    const { rows } = await boot(page, [{ ...ORDINARY, appt_status: 'Attended' }]);
    expect(buttonsOf(rows[0]).map(b => b.textContent.trim())).toEqual(['No Show', 'Cancel', 'Reschedule']);
  });
});

test('case.html: a row with no contact name shows the contact id, as before', async () => {
  const { rows } = await boot('case', [{ ...ORDINARY, contact_name: null }]);
  expect(rows[0].cells[7].innerHTML).toBe('1001');
});

// ── POST /api/book/:slug ───────────────────────────────────────────────────
describe('POST /api/book/:slug — a name holding < or > is refused', () => {
  const { getSlots } = require('../services/availabilityService');
  const apptService = require('../services/apptService');
  const contactService = require('../services/contactService');
  const FIRM_TZ = require('../lib/firmTime').firmTz();
  const booking = require('../routes/booking');
  const { signTs } = booking._test;
  const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

  const VIEW = { id: 7, slug: 'consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
    provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15,
    platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0,
    page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
    thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: null };
  const WHEN = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';

  /** A pool that knows the view and the lock; every other read finds nothing. `log` is what was asked, in order. */
  function makeDb() {
    const log = [];
    const conn = {
      query: async (sql) => {
        const f = flat(sql);
        if (/GET_LOCK/.test(f)) { log.push('GET_LOCK'); return [[{ lockAcquired: 1 }]]; }
        if (/RELEASE_LOCK/.test(f)) { log.push('RELEASE_LOCK'); return [[{ released: 1 }]]; }
        log.push('conn:' + f.slice(0, 40)); return [[]];
      },
      release: () => {}, destroy: () => {},
    };
    return {
      log,
      query: async (sql) => {
        const f = flat(sql);
        if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) { log.push('view'); return [[{ ...VIEW }]]; }
        log.push('read'); return [[]];
      },
      getConnection: async () => conn,
    };
  }

  let server, base, db;
  let ipN = 0;
  async function post(extra) {
    const ts = Date.now() - 5000;
    const body = { start: WHEN, website: '', ts, sig: signTs(ts),
      first: 'Ann', last: 'Applebaum', phone: '248-555-0142', note: 'see you <then>', ...extra };
    const r = await fetch(`${base}/api/book/consult`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.8.0.${++ipN}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(booking);
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.closeAllConnections(); server.close(done); });
  beforeEach(() => {
    jest.clearAllMocks();
    db = makeDb();
    getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [WHEN]])));
    apptService.createAppt.mockImplementation(async () => ({ appt_id: 9001 }));
    contactService.createContact.mockImplementation(async () => ({ contact_id: 501 }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { console.error.mockRestore(); });

  test('the control: an ordinary name books — a contact and an appointment are made, and the note stays free text', async () => {
    const r = await post({});
    expect([r.status, r.body.success]).toEqual([200, true]);
    expect(contactService.createContact).toHaveBeenCalledTimes(1);
    expect(contactService.createContact.mock.calls[0][1]).toMatchObject({ fname: 'Ann', lname: 'Applebaum', phone: '2485550142' });
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(apptService.createAppt.mock.calls[0][1]).toMatchObject({ contact_id: 501, note: 'see you <then>' });
    expect(db.log).toContain('GET_LOCK');
  });

  test.each([
    ['first, <', { first: '<b>Ann' }],
    ['first, >', { first: 'Ann>' }],
    ['last, <', { last: 'Apple<baum' }],
    ['last, >', { last: 'Applebaum>' }],
    ['first, a whole element', { first: '<img src=x onerror=alert(1)>' }],
    ['last, a whole element', { last: '"><script>alert(1)</script>' }],
  ])('%s: 400 missing_name, nothing read past the view, no contact and no appointment', async (_n, extra) => {
    const r = await post(extra);
    expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'missing_name' }]);
    expect(contactService.createContact).not.toHaveBeenCalled();
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(db.log).toEqual(['view']);
  });
});
