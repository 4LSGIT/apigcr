// tests/brandsBr3a.test.js
//
/**
 * Brands BR3a — staff pick the brand of an appointment they create.
 *
 *   1. brandService.stampable — null / '' / absent is the firm; an ACTIVE
 *      brand's id is accepted; a malformed id, an unknown brand and a retired
 *      one are each a 400, read fresh (never from the cache).
 *   2. POST /api/appts — the checked value reaches createAppt, after the body
 *      spread; a refused brand creates nothing. apptService is mocked (it is
 *      the collaborator, not the module under test); brandService is real, on
 *      a scripted db that throws on any other statement.
 *   3. The two dialogs in public/scripts.js (Schedule Appointment, and the
 *      new-contact dialog's first-appointment box), booted in jsdom with the
 *      stub shell of tests/unifiedEventsU2b.pickers.test.js: the Brand row is
 *      hidden with no active brand and on a failed load; lists active brands
 *      only; a pick puts brand_id in the POST body and switches the
 *      confirmation's manage link to {{firm.public_url}}; no pick sends no
 *      brand_id and keeps the link text the dialogs always wrote.
 *
 * Run:  npx jest tests/brandsBr3a.test.js
 */

'use strict';

const fs      = require('fs');
const path    = require('path');
const http    = require('http');
const express = require('express');
const { JSDOM } = require('jsdom');

const ROOT    = path.join(__dirname, '..');
const SCRIPTS = fs.readFileSync(path.join(ROOT, 'public/scripts.js'), 'utf8');

// ─── a scripted db: the one statement stampable may run ─────────────────────
function brandDb(rows) {
  const seen = [];
  return {
    seen,
    query: async (sql, params) => {
      seen.push([sql, params]);
      if (sql === 'SELECT id, active FROM brands WHERE id = ? LIMIT 1') {
        const r = rows.find((x) => x.id === params[0]);
        return [r ? [{ id: r.id, active: r.active }] : []];
      }
      throw new Error('unexpected statement: ' + sql);
    },
  };
}
const BRANDS = [{ id: 1, active: 1 }, { id: 2, active: 0 }];

// ─── 1. stampable ───────────────────────────────────────────────────────────
describe('brandService.stampable', () => {
  const { stampable } = require('../services/brandService');
  const refused = async (v) => { try { await stampable(brandDb(BRANDS), v); return null; } catch (e) { return [e.status, e.message]; } };

  test.each([[undefined], [null], ['']])('%j is the firm — null, and no query', async (v) => {
    const db = brandDb(BRANDS);
    expect(await stampable(db, v)).toBeNull();
    expect(db.seen).toEqual([]);
  });

  test.each([[1], ['1']])('an active brand %j is accepted as the number 1, read fresh', async (v) => {
    const db = brandDb(BRANDS);
    expect(await stampable(db, v)).toBe(1);
    expect(db.seen).toEqual([['SELECT id, active FROM brands WHERE id = ? LIMIT 1', [1]]]);
  });

  test.each([[true], [[1]], [{ id: 1 }], ['1 OR 1=1'], [0], [-1], [1.5], ['abc'], ['12345678901']])(
    'a malformed id %j is a 400 and never reaches the database', async (v) => {
      const db = brandDb(BRANDS);
      await expect(stampable(db, v)).rejects.toMatchObject({ status: 400, message: 'brand_id must be a brand id or null.' });
      expect(db.seen).toEqual([]);
    });

  test('an unknown brand is a 400', async () => {
    expect(await refused(99)).toEqual([400, 'Brand 99 does not exist.']);
  });

  test('a retired brand is a 400 — it keeps its appointments and takes no new ones', async () => {
    expect(await refused(2)).toEqual([400, expect.stringMatching(/retired/)]);
  });
});

// ─── 2. POST /api/appts ─────────────────────────────────────────────────────
function request(app, method, urlPath, { body } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

describe('POST /api/appts — the brand staff picked', () => {
  let app, apptService;
  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { userId: 5 }; next(); });
    jest.doMock('../services/apptService', () => ({ createAppt: jest.fn(async () => ({ appt_id: 900 })) }));
    apptService = require('../services/apptService');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = brandDb(BRANDS); next(); });
    app.use(require('../routes/api.appts'));
  });
  afterAll(() => { jest.dontMock('../lib/auth.jwtOrApiKey'); jest.dontMock('../services/apptService'); });
  beforeEach(() => { jest.clearAllMocks(); jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  const BODY = { contact_id: 77, appt_date: '2027-03-01 10:00:00', appt_length: 30 };

  test.each([[1, 1], ['1', 1]])('brand_id %j reaches createAppt as %j, beside the pinned staff source', async (v, want) => {
    const r = await request(app, 'POST', '/api/appts', { body: { ...BODY, brand_id: v, source: 'booking' } });
    expect(r.status).toBe(200);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    const arg = apptService.createAppt.mock.calls[0][1];
    expect(arg).toMatchObject({ contact_id: 77, source: 'staff', actingUserId: 5 });
    expect(arg.brand_id).toBe(want);
  });

  test.each([[undefined], [null], ['']])('brand_id %j is the firm: createAppt gets null', async (v) => {
    const r = await request(app, 'POST', '/api/appts', { body: v === undefined ? BODY : { ...BODY, brand_id: v } });
    expect(r.status).toBe(200);
    expect(apptService.createAppt.mock.calls[0][1].brand_id).toBeNull();
  });

  test.each([[99, /does not exist/], [2, /retired/], [true, /brand id or null/], [[1], /brand id or null/]])(
    'brand_id %j is a 400 and nothing is created', async (v, msg) => {
      const r = await request(app, 'POST', '/api/appts', { body: { ...BODY, brand_id: v } });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ status: 'error', message: expect.stringMatching(msg) });
      expect(apptService.createAppt).not.toHaveBeenCalled();
    });
});

// ─── 3. the two dialogs ─────────────────────────────────────────────────────
const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));
const tick = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));
const E = (w, id) => w.document.getElementById(id);

const LIVE = [
  { id: 1, name: 'Virtual Mediation Center', active: true },
  { id: 2, name: 'Old Brand', active: false },
  { id: 3, name: 'Tax <Prep>', active: true },
];

/** Boots scripts.js with a stub shell; `brands` is what GET /api/brands answers ('fail' → it throws). */
function boot(brands) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = [];
  window.apiSend = async (url, method, body) => {
    calls.push({ url, method, body });
    if (url === '/api/brands') {
      if (brands === 'fail') throw new Error('brands down');
      return { status: 'success', brands };
    }
    if (url.startsWith('/api/calendar-types/options')) {
      return { status: 'success', data: [{ option_id: 2, type_key: 'ss', label: 'Strategy Session', type_label: 'Strategy Session', length: 15, kind: 'meeting' }] };
    }
    if (url === '/api/intake/contact') return { id: 77, status: 'success' };
    if (url === '/api/appts') return { status: 'success', appt_id: 500, title: 'ok', message: 'ok' };
    if (url === '/api/availability') return { slots: {} };
    return { status: 'success' };
  };
  window.firmData = { users: [{ user: 1, user_name: 'Stuart', does_appts: 1 }], settings: {}, currentUser: { user: 1 }, firmTimezone: 'America/Detroit' };   // as the shell holds it: an appointment time is checked against the firm's now
  const swal = { last: null };
  window.Swal = {
    mixin: () => ({ fire: () => {} }),
    isLoading: () => false,
    showValidationMessage: (m) => { swal.validation = m; },
    resetValidationMessage: () => {},
    close: () => {},
    fire: (cfg) => {
      swal.last = cfg;
      window.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`;
      if (cfg.didOpen) cfg.didOpen();
      return new Promise(() => {});
    },
  };
  window.eval(SCRIPTS + '\n;window.E = E;');
  return { window, calls, swal };
}

const shown = (w, id) => E(w, id + 'Row').style.display !== 'none';
const texts = (w, id) => [...E(w, id).options].map((o) => o.textContent);
const change = (w, el) => el.dispatchEvent(new w.Event('change', { bubbles: true }));
const future = () => new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 16);
// One link text for the firm and for a brand: {{firm.public_url}} is resolved at send time
// against the appointment's brand (appts.brand_id, NULL = the firm), so the body's brand_id
// is what tells them apart. tests/manageLinkFirmAddress.test.js pins that no host is written.
const FIRM_LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';
const BRAND_LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';

describe.each([
  ['Schedule Appointment (newApptDialog)', 'naBrand', (w) => w.newApptDialog({ contactFixed: { id: 3, label: 'Jane' } })],
  ['the new-contact dialog', 'NCApptBrand', (w) => w.newContact()],
])('%s — the Brand row', (_name, id, open) => {
  test.each([['no brands', []], ['only a retired brand', [LIVE[1]]], ['a failed load', 'fail'], ['a malformed answer', undefined]])(
    'hidden with %s: one option, the firm', async (_n, brands) => {
      const { window, calls } = boot(brands);
      open(window);
      await tick(window);
      expect(calls.some((c) => c.url === '/api/brands' && c.method === 'GET')).toBe(true);
      expect(shown(window, id)).toBe(false);
      expect(texts(window, id)).toEqual(['The firm (no brand)']);
    });

  test('shown with an active brand: the firm first, then active brands only, names as text', async () => {
    const { window } = boot(LIVE);
    open(window);
    await tick(window);
    expect(shown(window, id)).toBe(true);
    expect(texts(window, id)).toEqual(['The firm (no brand)', 'Virtual Mediation Center', 'Tax <Prep>']);
    expect(E(window, id).value).toBe('');                       // the firm is the default
    expect(E(window, id).querySelector('prep')).toBeNull();     // a name is never markup
  });
});

test('a dialog reopened before the first load returns is filled once, not twice', async () => {
  const { window } = boot(LIVE);
  window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' } });
  window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' } });   // both fills land on the second dialog's select
  await tick(window);
  expect(texts(window, 'naBrand')).toEqual(['The firm (no brand)', 'Virtual Mediation Center', 'Tax <Prep>']);
});

describe('Schedule Appointment — submit and the confirmation link', () => {
  async function ready(brands) {
    const ctx = boot(brands);
    const { window } = ctx;
    window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' } });
    await tick(window);
    const sel = E(window, 'naTypeSelect');
    sel.value = 'ss'; sel.dispatchEvent(new window.Event('change'));
    E(window, 'naDate').value = future();
    E(window, 'naSMS').checked = true;
    change(window, E(window, 'naSMS'));
    return ctx;
  }

  test('no pick: no brand_id in the body, and the link the dialog always wrote', async () => {
    const { window, calls, swal } = await ready(LIVE);
    expect(E(window, 'naConfirmMsg').value.endsWith('To view or cancel it: ' + FIRM_LINK)).toBe(true);
    const out = await swal.last.preConfirm();
    expect(out && out.data).toBeTruthy();
    const appt = calls.find((c) => c.url === '/api/appts');
    expect(appt.body).toMatchObject({ contact_id: 3, type_key: 'ss' });
    expect('brand_id' in appt.body).toBe(false);
  });

  test('a pick: brand_id (a number) in the body; changing the Brand rewrites the link to {{firm.public_url}}', async () => {
    const { window, calls, swal } = await ready(LIVE);
    E(window, 'naBrand').value = '1';
    change(window, E(window, 'naBrand'));                        // the form's own onchange recomputes
    expect(E(window, 'naConfirmMsg').value.endsWith('To view or cancel it: ' + BRAND_LINK)).toBe(true);
    expect(E(window, 'naConfirmMsg').value).not.toContain('4lsg.com');
    await swal.last.preConfirm();
    expect(calls.find((c) => c.url === '/api/appts').body.brand_id).toBe(1);
    // back to the firm: the literal link returns
    E(window, 'naBrand').value = '';
    change(window, E(window, 'naBrand'));
    expect(E(window, 'naConfirmMsg').value.endsWith(FIRM_LINK)).toBe(true);
  });
});

describe('the new-contact dialog — submit and the confirmation link', () => {
  async function ready() {
    const ctx = boot(LIVE);
    const { window } = ctx;
    window.newContact();
    await tick(window);
    E(window, 'NCName').value = 'Test Person';
    E(window, 'NCPhone').value = '(555) 555-1212';
    E(window, 'NCApptOn').checked = true;
    const sel = E(window, 'NCApptTypeSel');
    sel.value = 'ss'; sel.dispatchEvent(new window.Event('change'));
    E(window, 'NCApptDate').value = future();
    E(window, 'NCApptSMS').checked = true;
    change(window, E(window, 'NCApptSMS'));
    return ctx;
  }

  test('no pick: no brand_id, the firm link', async () => {
    const { window, calls, swal } = await ready();
    expect(E(window, 'NCApptConfirmMsg').value.endsWith('To view or cancel it: ' + FIRM_LINK)).toBe(true);
    expect(await swal.last.preConfirm()).not.toBe(false);
    expect('brand_id' in calls.find((c) => c.url === '/api/appts').body).toBe(false);
  });

  test('a pick: brand_id 3 in the appointment body and the {{firm.public_url}} link', async () => {
    const { window, calls, swal } = await ready();
    E(window, 'NCApptBrand').value = '3';
    change(window, E(window, 'NCApptBrand'));
    expect(E(window, 'NCApptConfirmMsg').value.endsWith('To view or cancel it: ' + BRAND_LINK)).toBe(true);
    expect(await swal.last.preConfirm()).not.toBe(false);
    expect(calls.find((c) => c.url === '/api/appts').body).toMatchObject({ contact_id: 77, brand_id: 3 });
  });
});
