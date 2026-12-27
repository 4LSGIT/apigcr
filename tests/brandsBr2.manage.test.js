/**
 * tests/brandsBr2.manage.test.js
 *
 * Brands BR2 — the manage page reads the appointment's brand
 * (routes/manage.js; ref/BRANDS_DESIGN.md).
 *
 *   - GET /api/m/:token: phone, logo, logo link and the fallback link are the
 *     brand's where it has one, else the firm's; the VIEW's logo still wins
 *     over both; the allow flags, cutoff and horizon stay firm-wide.
 *   - The cancel and reschedule texts: the brand's template else the firm's,
 *     sent from the brand's line else sms_default_from; the template sees the
 *     brand ({{firm.*}} merged) with no lookup of the appointment.
 *   - GET /api/manage-config (no token) is the brand of the public host the
 *     request came for (hosts.brand_id), else the firm.
 *
 * "REGRESSION" tests pin the UNBRANDED response, text, sender and statements
 * against literals written from the code before brands; they were run green
 * against origin/main's routes/manage.js.
 *
 * HARNESS: the real router on an express app, real resolverService /
 * settingsService / brandService over the scripted db of
 * tests/helpers/brandsBr2World.js (it throws on an unknown statement). Mocked:
 * apptService (the cancel / reschedule writes), availabilityService, the SMS
 * edge, the opt-out lookup, alerting.
 *
 *   npx jest tests/brandsBr2.manage.test.js
 */

'use strict';

jest.mock('../services/apptService', () => ({
  cancelAppt: jest.fn(async () => ({})),
  rescheduleAppt: jest.fn(async () => ({ new_appt_id: 778 })),
  createAppt: jest.fn(async () => ({ appt_id: 777 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn() }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/optoutService', () => ({
  ...jest.requireActual('../services/optoutService'),
  findOptedOut: jest.fn(async () => []),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const express = require('express');
const { DateTime } = require('luxon');
const { SETTINGS, BRAND, brandWithout, makeDb, primeFirm, resetFirm, settle,
  BRAND_LOOKUP, BRAND_ROW } = require('./helpers/brandsBr2World');
const brandService = require('../services/brandService');
const phoneService = require('../services/phoneService');
const availability = require('../services/availabilityService');
const { alert } = require('../lib/alerting');
const manage = require('../routes/manage');

const TOKEN = 'b'.repeat(32);
const tomorrow10 = () => DateTime.now().setZone('America/Detroit').plus({ days: 1 }).set({ hour: 10, minute: 0 }).toFormat('yyyy-MM-dd HH:mm');
const dayAfter10 = () => DateTime.now().setZone('America/Detroit').plus({ days: 2 }).set({ hour: 10, minute: 0 }).toFormat('yyyy-MM-dd HH:mm');

const CONTACTS = { 55: { contact_id: 55, contact_fname: 'Dana', contact_phone: '3135550155', contact_email: 'dana@example.com' } };
const TOKEN_SELECT = /FROM appts a .*WHERE a\.appt_manage_token = \?/;

let db;
let appt;
let server;
let base;
let ipN = 0;

function world(o = {}) {
  appt = { appt_id: 700, appt_client_id: 55, appt_case_id: '', appt_status: 'Scheduled', appt_type: 'Mediation', appt_platform: 'Zoom',
    appt_length: 30, appt_with: 9, appt_view_id: 5, appt_source: null, brand_id: null, appt_start: tomorrow10(),
    contact_fname: 'Dana', user_fname: 'Stuart', user_lname: null, user_name: 'ss', user_real_name: 'Not Shown',
    view_logo_url: null, view_logo_link_url: null, view_accent_color: null, ...(o.appt || {}) };
  db = makeDb({
    contacts: CONTACTS, brands: { 3: BRAND }, appts: {}, ...o,
    extra: [
      ...(o.extra || []),   // first: a test may replace a statement below
      [TOKEN_SELECT, (p) => [p[0] === TOKEN ? [{ ...appt }] : []]],
      [/FROM appts a LEFT JOIN users u ON u\.user = a\.appt_with WHERE a\.appt_client_id = \?/, () => [[]]],
      [/^SELECT GET_LOCK/, () => [[{ lockAcquired: 1 }]]],
      [/^SELECT RELEASE_LOCK/, () => [[{ r: 1 }]]],
      [/^SELECT appt_status FROM appts WHERE appt_id/, () => [[{ appt_status: appt.appt_status }]]],
      [/^SELECT appt_manage_token FROM appts WHERE appt_id = \? LIMIT 1$/, () => [[{ appt_manage_token: 'c'.repeat(32) }]]],
    ],
  });
  return db;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(manage);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  resetFirm();
});
beforeEach(async () => {
  jest.clearAllMocks();
  brandService.invalidate();
  await primeFirm();
});

const headers = () => ({ 'content-type': 'application/json', 'x-forwarded-for': `10.9.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}` });
const getSummary = async () => (await fetch(`${base}/api/m/${TOKEN}`, { headers: headers() })).json();
const post = (what, body = {}) => fetch(`${base}/api/m/${TOKEN}/${what}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
const smsSent = () => settle(() => phoneService.sendSms.mock.calls.length > 0);

// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/m/:token', () => {
  const FIRM_RESPONSE = () => ({
    status: 'Scheduled',
    appt: { type: 'Mediation', platform: 'Zoom', start: tomorrow10(), length: 30, provider_name: 'Stuart', contact_first: 'Dana' },
    can_cancel: true, can_reschedule: true, can_modify: true, can_rebook: false,
    canceled_on: null, cutoff_min: 0, horizon_days: 30, others: [],
    fallback: { kind: 'book', url: 'https://firm.example/book', button_text: 'Book with the firm' },
    logo_url: 'https://firm.example/logo.png', logo_link_url: 'https://firm.example',
    accent_color: null, firm_phone: '(248) 555-0100', favicon_url: null,
    firm_tz: 'America/Detroit',   // T8d-3: the page's zone rides this answer (tests/bookingFirmTz.test.js)
    // leads L1: "Add to calendar" for a Scheduled appointment (tests/leadsL1.calendar.test.js)
    calendar: { ics_url: `/api/m/${TOKEN}/calendar.ics`, google_url: expect.stringMatching(/^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE&/) },
  });

  test('REGRESSION no brand: the firm\'s response, key for key, and no brand statement', async () => {
    world();
    expect(await getSummary()).toEqual(FIRM_RESPONSE());
    expect(db.count(BRAND_ROW) + db.count(BRAND_LOOKUP)).toBe(0);
    expect(db.settingsAsked).toEqual([['manage_cutoff_min', 'manage_horizon_days', 'manage_reschedule_template', 'manage_cancel_template',
      'manage_fallback_url', 'manage_allow_cancel', 'manage_allow_reschedule', 'manage_allow_rebook',
      'fe-firm_logo_url', 'fe-firm_site_url', 'fe-firm_phone']]);
  });

  // "With …" is lib/staffName workingName — the name the provider works under,
  // never users.user_real_name (which may differ on purpose). Both reads return
  // ONLY the columns they select (tests/helpers/projectedRow.js).
  test('the provider is named as they work, here and on the client\'s other appointments', async () => {
    const { projectedRow } = require('./helpers/projectedRow');
    const charlie = { user_fname: 'Charlie', user_lname: 'Green', user_name: 'CG', user_real_name: 'Charlie Grunberger' };
    const desk = { user_fname: null, user_lname: null, user_name: 'Front Desk', user_real_name: 'Someone Else' };
    world({ extra: [
      [TOKEN_SELECT, (p, flat) => [[projectedRow(flat, { a: appt, c: appt, u: charlie, bv: { logo_url: null, logo_link_url: null, accent_color: null } }, { appt_start: appt.appt_start })]]],
      [/FROM appts a LEFT JOIN users u ON u\.user = a\.appt_with WHERE a\.appt_client_id = \?/, (p, flat) => [[charlie, desk, null].map((u, i) =>
        projectedRow(flat, { a: { appt_type: 'Consult', appt_manage_token: null }, u: u || { user_fname: null, user_lname: null, user_name: null } }, { start: `2031-01-0${i + 1} 10:00` }))]],
    ] });
    const r = await getSummary();
    expect(r.appt.provider_name).toBe('Charlie Green');
    expect(r.others.map((o) => o.provider_name)).toEqual(['Charlie Green', 'Front Desk', null]);
    expect(JSON.stringify(r)).not.toMatch(/Grunberger|Someone Else/);
  });

  test('REGRESSION a brand_id naming no row → the firm\'s response', async () => {
    world({ appt: { brand_id: 999 } });
    expect(await getSummary()).toEqual(FIRM_RESPONSE());
  });

  test('the appointment\'s brand: phone, logo, logo link, fallback and tab icon — the same keys, nothing else moved', async () => {
    world({ appt: { brand_id: 3 } });
    expect(await getSummary()).toEqual({
      ...FIRM_RESPONSE(),
      fallback: { kind: 'book', url: 'https://vmc.example/book', button_text: 'Book a mediation' },
      logo_url: 'https://vmc.example/logo.png', logo_link_url: 'https://vmc.example/',
      firm_phone: '(248) 783-2000', favicon_url: 'https://vmc.example/favicon.ico', accent_color: '#8c52ff',
    });
  });

  test('accent colour (BR15): the brand\'s when the view sets none; none, or not #rrggbb: the page default', async () => {
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('accent_color') } });
    expect((await getSummary()).accent_color).toBeNull();
    require('../services/brandService').invalidate();
    world({ appt: { brand_id: 3 }, brands: { 3: { ...BRAND, accent_color: 'red;}' } } });
    expect((await getSummary()).accent_color).toBeNull();
    require('../services/brandService').invalidate();
    world({ appt: { brand_id: 3 }, brands: { 3: { ...BRAND, accent_color: '#ABCDEF' } } });
    expect((await getSummary()).accent_color).toBe('#ABCDEF');
    require('../services/brandService').invalidate();
    world({ appt: {} });
    expect((await getSummary()).accent_color).toBeNull();
  });

  test('a brand without a tab icon: null, the page keeps its own', async () => {
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('favicon_url') } });
    expect((await getSummary()).favicon_url).toBeNull();
  });

  test('the VIEW\'s logo and link still win — over the brand and over the firm', async () => {
    const viewLook = { view_logo_url: 'https://view.example/v.png', view_logo_link_url: 'https://view.example', view_accent_color: '#123456' };
    world({ appt: { brand_id: 3, ...viewLook } });
    const branded = await getSummary();
    expect([branded.logo_url, branded.logo_link_url, branded.accent_color]).toEqual(['https://view.example/v.png', 'https://view.example', '#123456']);
    expect(branded.firm_phone).toBe('(248) 783-2000');     // the rest is still the brand's
    world({ appt: viewLook });
    const firm = await getSummary();
    expect([firm.logo_url, firm.logo_link_url, firm.firm_phone]).toEqual(['https://view.example/v.png', 'https://view.example', '(248) 555-0100']);
  });

  test('a view with a logo but no link: the link falls to the brand, not the firm', async () => {
    world({ appt: { brand_id: 3, view_logo_url: 'https://view.example/v.png' } });
    const r = await getSummary();
    expect([r.logo_url, r.logo_link_url]).toEqual(['https://view.example/v.png', 'https://vmc.example/']);
  });

  test.each([
    ['logo_url', { logo_url: 'https://firm.example/logo.png' }],
    ['site_url', { logo_link_url: 'https://firm.example' }],
    ['phone', { firm_phone: '(248) 555-0100' }],
    ['manage_fallback_url', { fallback: { kind: 'book', url: 'https://firm.example/book', button_text: 'Book with the firm' } }],
  ])('a brand without %s: that one value is the firm\'s, the others stay the brand\'s', async (field, firmPart) => {
    world({ appt: { brand_id: 3 } });
    const full = await getSummary();
    brandService.invalidate();
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout(field) } });
    expect(await getSummary()).toEqual({ ...full, ...firmPart });
  });

  test('no fallback link on the brand or the firm → the brand\'s site, then the firm\'s', async () => {
    const settings = { ...SETTINGS, manage_fallback_url: null };
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('manage_fallback_url') }, settings });
    expect((await getSummary()).fallback).toEqual({ kind: 'site', url: 'https://vmc.example/', button_text: 'Visit our website →' });
    brandService.invalidate();
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('manage_fallback_url', 'site_url') }, settings });
    expect((await getSummary()).fallback).toEqual({ kind: 'site', url: 'https://firm.example', button_text: 'Visit our website →' });
  });

  test('a brand\'s fallback link without button text gets the page\'s default label', async () => {
    world({ appt: { brand_id: 3 }, brands: { 3: { ...BRAND, manage_fallback_url: { url: 'https://vmc.example/book' } } } });
    expect((await getSummary()).fallback).toEqual({ kind: 'book', url: 'https://vmc.example/book', button_text: 'Book a new time →' });
  });

  test('the allow flags, cutoff and horizon are the firm\'s for a branded appointment too', async () => {
    const settings = { ...SETTINGS, manage_allow_reschedule: '0', manage_allow_cancel: '1', manage_cutoff_min: '15', manage_horizon_days: '45' };
    // Even a brand row carrying such keys cannot move them.
    const sneaky = { ...BRAND, allow_reschedule: true, manage_allow_reschedule: '1', cutoff_min: 0, horizon_days: 1 };
    world({ appt: { brand_id: 3 }, brands: { 3: sneaky }, settings });
    const r = await getSummary();
    expect([r.can_cancel, r.can_reschedule, r.cutoff_min, r.horizon_days]).toEqual([true, false, 15, 45]);
  });

  // hosts-routes S4c1b: no token, so no appointment — the HOST decides whose page it is
  describe('GET /api/manage-config (no token) is branded by the public host the request came for', () => {
    const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
    const HOSTS = [
      { id: 1, hostname: 'firm.example', is_primary: 1, redirect_to_primary: 0, brand_id: null },
      { id: 2, hostname: 'vmc.example', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
      { id: 3, hostname: 'gone.example', is_primary: 1, redirect_to_primary: 0, brand_id: 99 },
    ];
    const FIRM_ANSWER = { fallback: { kind: 'book', url: 'https://firm.example/book', button_text: 'Book with the firm' },
      logo_url: 'https://firm.example/logo.png', logo_link_url: 'https://firm.example', firm_phone: '(248) 555-0100', favicon_url: null };
    const config = async (host) => {
      const res = await fetch(`${base}/api/manage-config`, { headers: { ...headers(), ...(host ? { 'x-original-host': host } : {}) } });
      return { res, json: await res.json() };
    };
    beforeEach(() => seedPublicHosts(HOSTS));
    afterAll(() => resetPublicHosts());

    test.each([
      ['no host header beyond the socket\'s', null],
      ['the firm\'s own public host', 'firm.example'],
      ['a host that is no row', 'elsewhere.example'],
    ])('%s: the firm, and no brand is read', async (_n, host) => {
      world({ appt: { brand_id: 3 } });
      const { res, json } = await config(host);
      expect(json).toEqual(FIRM_ANSWER);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(db.count(BRAND_ROW)).toBe(0);
    });

    test('a brand\'s host: the brand\'s link, logo, site, phone and tab icon — what an appointment of the brand gets', async () => {
      world();
      const { res, json } = await config('vmc.example');
      expect(json).toEqual({ fallback: { kind: 'book', url: 'https://vmc.example/book', button_text: 'Book a mediation' },
        logo_url: 'https://vmc.example/logo.png', logo_link_url: 'https://vmc.example/', firm_phone: '(248) 783-2000', favicon_url: 'https://vmc.example/favicon.ico' });
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(db.count(BRAND_ROW)).toBe(1);
    });

    test('a brand that has only some of them: the rest are the firm\'s', async () => {
      world({ brands: { 3: brandWithout('logo_url', 'phone', 'manage_fallback_url', 'favicon_url') } });
      const { json } = await config('VMC.example:443');
      expect(json).toEqual({ ...FIRM_ANSWER, logo_link_url: 'https://vmc.example/' });
    });

    test('a host whose brand row is gone: the firm', async () => {
      world();
      expect((await config('gone.example')).json).toEqual(FIRM_ANSWER);
    });

    test('the brand\'s row cannot be read: the firm, not a 500; a retired brand still applies', async () => {
      world();
      const spy = jest.spyOn(brandService, 'getCached').mockRejectedValue(new Error('brands-boom'));
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { res, json } = await config('vmc.example');
        expect(res.status).toBe(200);
        expect(json).toEqual(FIRM_ANSWER);
        expect(quiet.mock.calls.join(' ')).toMatch(/brand overlay failed.*brands-boom/);
      } finally { spy.mockRestore(); quiet.mockRestore(); }
      world({ brands: { 3: { ...BRAND, active: 0 } } });
      brandService.invalidate();
      expect((await config('vmc.example')).json.logo_url).toBe('https://vmc.example/logo.png');
    });

    test('a host list that cannot be read: the firm, not an error', async () => {
      world();
      const publicHosts = require('../lib/publicHosts');
      const spy = jest.spyOn(publicHosts, 'brandOfHost').mockImplementation(() => { throw new Error('hosts-boom'); });
      try {
        const { res, json } = await config('vmc.example');
        expect(res.status).toBe(200);
        expect(json).toEqual(FIRM_ANSWER);
      } finally { spy.mockRestore(); }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the cancel text', () => {
  test('REGRESSION no brand: the firm\'s template from sms_default_from, by the same statements', async () => {
    world();
    expect((await post('cancel')).status).toBe(200);
    await smsSent();
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2485550001', '3135550155', 'Firm: Dana, your visit is canceled.', { sentBy: 0, purpose: 'reply' }]]);
    expect(db.sql.filter((s) => !TOKEN_SELECT.test(s))).toEqual([
      'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
      'SELECT `contacts`.`contact_id` AS `contacts__contact_id`, `contacts`.`contact_fname` AS `contacts__contact_fname` FROM `contacts` WHERE `contacts`.`contact_id` = ? LIMIT 1',
      'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
      'SELECT contact_phone FROM contacts WHERE contact_id = ?',
    ]);
    expect(db.settingsAsked[1]).toEqual(['sms_default_from']);
    expect(alert).not.toHaveBeenCalled();
  });

  test('the brand\'s template from the brand\'s line', async () => {
    world({ appt: { brand_id: 3 } });
    await post('cancel');
    await smsSent();
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2487832000', '3135550155', 'VMC: Dana, your mediation is canceled.', { sentBy: 0, purpose: 'reply' }]]);
    expect(db.count(BRAND_LOOKUP)).toBe(0);
  });

  test('a brand without its own cancel text: the firm\'s text, still from the brand\'s line', async () => {
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('manage_cancel_template') } });
    await post('cancel');
    await smsSent();
    expect(phoneService.sendSms.mock.calls[0].slice(1)).toEqual(['2487832000', '3135550155', 'Firm: Dana, your visit is canceled.', { sentBy: 0, purpose: 'reply' }]);
  });

  test('a brand without its own line: the brand\'s text from sms_default_from', async () => {
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('sms_from') } });
    await post('cancel');
    await smsSent();
    expect(phoneService.sendSms.mock.calls[0].slice(1)).toEqual(['2485550001', '3135550155', 'VMC: Dana, your mediation is canceled.', { sentBy: 0, purpose: 'reply' }]);
  });

  test('the firm\'s template resolves {{firm.*}} as the brand for a branded appointment, with no appts lookup', async () => {
    const settings = { ...SETTINGS, manage_cancel_template: '{{firm.name}} canceled it. Rebook: {{firm.public_url}}/b — {{brand.slug|default:firm}}' };
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('manage_cancel_template') }, settings });
    await post('cancel');
    await smsSent();
    expect(phoneService.sendSms.mock.calls[0][3]).toBe('Mediation Center canceled it. Rebook: https://vmc.example/b — vmc');
    expect(db.count(BRAND_LOOKUP)).toBe(0);
    jest.clearAllMocks();
    world({ settings });
    await post('cancel');
    await smsSent();
    expect(phoneService.sendSms.mock.calls[0][3]).toBe('Firm LLP canceled it. Rebook: https://pub.firm.example/b — firm');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the reschedule text', () => {
  const reschedule = async () => {
    availability.getSlots.mockImplementation(async (_c, { providerIds }) => ({ [providerIds[0]]: [dayAfter10()] }));
    const res = await post('reschedule', { start: dayAfter10() });
    expect(res.status).toBe(200);
    await smsSent();
  };

  test('REGRESSION no brand: the firm\'s template from sms_default_from', async () => {
    world();
    await reschedule();
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2485550001', '3135550155', 'Firm: Dana, your new time is set.', { sentBy: 0, purpose: 'reply' }]]);
    expect(db.settingsAsked[db.settingsAsked.length - 1]).toEqual(['sms_default_from']);
    expect(db.count(BRAND_ROW) + db.count(BRAND_LOOKUP)).toBe(0);
  });

  test('the brand\'s template from the brand\'s line — the successor is the predecessor\'s brand, not looked up', async () => {
    world({ appt: { brand_id: 3 } });
    await reschedule();
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2487832000', '3135550155', 'VMC: Dana, your mediation moved.', { sentBy: 0, purpose: 'reply' }]]);
    expect(db.count(BRAND_LOOKUP)).toBe(0);
  });

  test('a brand without its own reschedule text: the firm\'s, from the brand\'s line', async () => {
    world({ appt: { brand_id: 3 }, brands: { 3: brandWithout('manage_reschedule_template') } });
    await reschedule();
    expect(phoneService.sendSms.mock.calls[0].slice(1)).toEqual(['2487832000', '3135550155', 'Firm: Dana, your new time is set.', { sentBy: 0, purpose: 'reply' }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('fireManageSms when the brand row cannot be read', () => {
  test.each([
    ['a text that names the brand', '{{firm.name}}: your visit is canceled.'],
    ['a text with no firm / brand placeholder', 'Hi {{contacts.contact_fname}}, canceled.'],
  ])('%s: an alert, and nothing from the firm\'s line', async (_n, template) => {
    world({ extra: [[BRAND_ROW, () => { throw new Error('connection lost'); }]] });
    manage._test.fireManageSms(db, template, { contactId: 55, apptId: 700, kind: 'cancel', brandId: 3 });
    await settle(() => alert.mock.calls.length > 0);
    expect(alert.mock.calls).toEqual([[db, expect.objectContaining({
      kind: 'manage_cancel_sms_failed', severity: 'error', group_key: 'manage_sms:cancel',
      message: 'appt=700 contact=55: connection lost' })]]);
    await settle(() => false, 20);
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(db.settingsAsked).toEqual([]);          // sms_default_from was never read
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('fireManageSms called without a brand (an older caller shape) is the firm', () => {
  test('REGRESSION no brandId argument → sms_default_from', async () => {
    world();
    manage._test.fireManageSms(db, 'Plain text', { contactId: 55, apptId: 700, kind: 'cancel' });
    await smsSent();
    expect(phoneService.sendSms.mock.calls).toEqual([[db, '2485550001', '3135550155', 'Plain text', { sentBy: 0, purpose: 'reply' }]]);
  });
});
