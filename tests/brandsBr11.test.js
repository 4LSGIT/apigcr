/**
 * Brands BR11 — the client portal as a brand (ref/BRANDS_DESIGN.md "The portal").
 *
 *   lib/portalBrand.js             brandIdOf(req): the one seam to the request's
 *                                  host: the brand of a role-portal host row, null (the firm) on every other.
 *   routes/portal.branding.js      getBranding(db, brandId): the brand's logo,
 *                                  favicon, website and phone over the firm's
 *                                  portal values; a blank inherits; logo_href is
 *                                  null beside a brand's own logo. No brand, a
 *                                  missing row, a failed read → the firm's answer.
 *   services/portalAuthService.js  requestPin({ brandId }): the code's message
 *                                  names the brand and goes out from its line /
 *                                  address, else the firm's.
 *
 * "REGRESSION" tests pin the UNBRANDED answer, message, subject, sender and
 * statements against literals written from the code before this slice.
 *
 * HARNESS: the real route handler, the real portalAuthService and the real
 * brandService over a scripted database that throws on a statement it does not
 * know. Mocked: settingsService (the firm's senders and the SMS cap), the SMS
 * and email edges, alerting. The seam is replaced with jest.spyOn to stand for
 * a brand's host — the only way a brand id reaches either caller.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'brands-br11-test-signing-key'; // secret-scan: allow

jest.mock('../services/settingsService', () => ({ getSetting: jest.fn(), getSettings: jest.fn() }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn() }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const crypto = require('crypto');
const settingsService = require('../services/settingsService');
const phoneService = require('../services/phoneService');
const emailService = require('../services/emailService');
const brandService = require('../services/brandService');
const portalBrand = require('../lib/portalBrand');
const branding = require('../routes/portal.branding');
const portalAuthRoute = require('../routes/portal.auth');
const svc = require('../services/portalAuthService');

const UTC_YM = new Date().toISOString().slice(0, 7);
const BRAND = Object.freeze({
  id: 3, slug: 'vmc', name: 'Mediation Center', active: 1,
  logo_url: 'https://vmc.example/logo.svg', favicon_url: 'https://vmc.example/icon.png',
  site_url: 'https://vmc.example/', phone: '2487832000',
  sms_from: '2487830000', email_from: 'hello@vmc.example', email: 'office@vmc.example',
});
const SETTINGS = Object.freeze({
  portal_logo_url: 'https://firm.example/portal.png', portal_favicon_url: 'https://firm.example/portal.ico',
  portal_logo_href: 'https://firm.example/clients', 'fe-firm_logo_url': 'https://firm.example/logo.png',
  'fe-firm_site_url': 'https://firm.example', 'fe-firm_phone': '2485550100',
});
const FIRM = Object.freeze({
  logo_url: 'https://firm.example/portal.png', favicon_url: 'https://firm.example/portal.ico',
  logo_href: 'https://firm.example/clients', site_url: 'https://firm.example', phone: '2485550100',
});
const BRAND_SQL = 'SELECT * FROM brands WHERE id = ? LIMIT 1';
const SETTINGS_SQL = 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?, ?, ?, ?, ?, ?)';

/** A database that knows the portal's statements and throws on any other. */
function makeDb({ brand = BRAND, brandThrows = false, settings = SETTINGS, contacts = [{ contact_id: 7 }] } = {}) {
  const sql = [];
  return {
    sql,
    count: (text) => sql.filter((s) => s === text).length,
    query: async (text, params = []) => {
      const flat = String(text).replace(/\s+/g, ' ').trim();
      sql.push(flat);
      if (flat === SETTINGS_SQL) return [Object.entries(settings).map(([key, value]) => ({ key, value }))];
      if (flat === BRAND_SQL) {
        if (brandThrows) throw new Error('brands is down');
        return [brand && Number(params[0]) === brand.id ? [{ ...brand }] : []];
      }
      if (/FROM contact_phones/.test(flat) || /FROM contact_emails/.test(flat)) return [contacts];
      if (/^SELECT portal_enabled FROM contacts/.test(flat)) return [[{ portal_enabled: 1 }]];
      if (/^UPDATE app_settings SET `value` = \? WHERE `key` = 'portal_sms_counter'/.test(flat)) return [{ affectedRows: 1 }];
      if (/^INSERT INTO portal_login_pins/.test(flat)) return [{ insertId: 1 }];
      if (/^INSERT INTO portal_access_log/.test(flat)) return [{ insertId: 1 }];
      throw new Error('unscripted statement: ' + flat);
    },
  };
}

let ipN = 0;
const fakeReq = (db, over = {}) => ({ db, headers: { 'x-forwarded-for': '10.11.0.' + (++ipN) }, query: {}, params: {}, body: {}, ...over });
function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: null,
    set(k, v) { res.headers[k] = v; return res; }, status(c) { res.statusCode = c; return res; }, json(b) { res.body = b; return res; } };
  return res;
}
/** Bounded: resolves when `done()` is true, or throws after 2 s. */
async function settle(done) {
  const until = Date.now() + 2000;
  while (!done()) {
    if (Date.now() > until) throw new Error('never settled');
    await new Promise((r) => setTimeout(r, 2));
  }
}
const quietErrors = () => jest.spyOn(console, 'error').mockImplementation(() => {});

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  brandService.invalidate();
  phoneService.sendSms.mockResolvedValue({});
  emailService.sendEmail.mockResolvedValue({});
  settingsService.getSetting.mockImplementation(async (db, key) => (key === 'sms_default_from' ? '2485550199' : null));
  settingsService.getSettings.mockImplementation(async (db, keys) => {
    const out = {};
    for (const k of keys) out[k] = null;
    if (keys.includes('portal_sms_counter')) { out.portal_sms_counter = JSON.stringify({ ym: UTC_YM, count: 0, alerted_ym: '' }); out.portal_sms_monthly_cap = '300'; }
    if (keys.includes('portal_email_from')) { out.portal_email_from = 'portal@firm.example'; out.email_default_from = 'office@firm.example'; }
    return out;
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('lib/portalBrand — the seam', () => {
  const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
  const on = (host, extra = {}) => ({ headers: { host, ...(extra.headers || {}) }, hostname: host, query: { brand_id: 9 }, body: { brand_id: 9 } });
  const savedMode = process.env.FRONT_DOOR_MODE;
  beforeEach(() => {
    delete process.env.FRONT_DOOR_MODE;   // mode off: the host is x-original-host, else Host
    seedPublicHosts([
      { id: 1, hostname: 'firm.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
      { id: 2, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
      { id: 3, hostname: 'portal.vmc.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 3 },
      { id: 4, hostname: 'portal.firm.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: null },
      { id: 5, hostname: 'staff.example', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null },
    ]);
  });
  afterEach(() => { resetPublicHosts(); if (savedMode === undefined) delete process.env.FRONT_DOOR_MODE; else process.env.FRONT_DOOR_MODE = savedMode; });

  test('a brand\'s portal host is that brand; nothing the request carries chooses it', () => {
    expect(portalBrand.brandIdOf(on('portal.vmc.example'))).toBe(3);
    expect(portalBrand.brandIdOf(on('PORTAL.vmc.example:443'))).toBe(3);
  });

  test('a client-sent x-original-host chooses the host only in mode off; in accept it is ignored unless the front door sent it', () => {
    const spoof = () => on('staff.example', { headers: { 'x-original-host': 'portal.vmc.example' } });   // a fresh request each time: the front door's reading is kept per request
    expect(portalBrand.brandIdOf(spoof())).toBe(3);                     // mode off: the header IS the host (no front door yet)
    process.env.FRONT_DOOR_MODE = 'accept';
    expect(portalBrand.brandIdOf(spoof())).toBeNull();                  // accept: not from the front door, so the raw Host
    expect(portalBrand.brandIdOf(on('portal.vmc.example', { headers: { 'x-original-host': 'staff.example' } }))).toBe(3);
  });

  test('everything else is the firm: no request, the app host, an unknown host, the firm\'s portal host, and a brand\'s PUBLIC host (it serves no portal)', () => {
    for (const req of [undefined, {}, on('staff.example'), on('nobody.example'), on('portal.firm.example'), on('vmc.example'), on('firm.example')]) {
      expect(portalBrand.brandIdOf(req)).toBeNull();
    }
  });

  test('a host list that cannot be read is the firm, not an error; the answer is a value, not a Promise', () => {
    const spy = jest.spyOn(require('../lib/publicHosts'), 'isPortal').mockImplementation(() => { throw new Error('boom'); });
    try { expect(portalBrand.brandIdOf(on('portal.vmc.example'))).toBeNull(); } finally { spy.mockRestore(); }
    expect(typeof portalBrand.brandIdOf(on('portal.vmc.example'))).toBe('number');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('getBranding(db, brandId)', () => {
  test('REGRESSION no brand: the firm\'s portal answer from the one settings statement', async () => {
    for (const args of [[], [null], [undefined]]) {
      const db = makeDb();
      expect(await branding._getBranding(db, ...args)).toEqual(FIRM);
      expect(db.sql).toEqual([SETTINGS_SQL]);
    }
  });

  test('a brand with everything: its logo, favicon, website and phone; the logo links nowhere of the firm\'s', async () => {
    const db = makeDb();
    expect(await branding._getBranding(db, 3)).toEqual({
      logo_url: 'https://vmc.example/logo.svg', favicon_url: 'https://vmc.example/icon.png',
      logo_href: null, site_url: 'https://vmc.example/', phone: '2487832000',
    });
    expect(db.sql).toEqual([SETTINGS_SQL, BRAND_SQL]);
  });

  test('a brand with a logo and no favicon: the brand\'s logo is the icon, not the firm\'s icon', async () => {
    const db = makeDb({ brand: { ...BRAND, favicon_url: null } });
    expect((await branding._getBranding(db, 3)).favicon_url).toBe('https://vmc.example/logo.svg');
  });

  test('each blank inherits the firm\'s portal value on its own', async () => {
    const noLogo = await branding._getBranding(makeDb({ brand: { ...BRAND, logo_url: '  ' } }), 3);
    expect(noLogo).toEqual({ ...FIRM, favicon_url: 'https://vmc.example/icon.png', site_url: 'https://vmc.example/', phone: '2487832000' });
    brandService.invalidate();
    const bare = await branding._getBranding(makeDb({ brand: { id: 3, slug: 'vmc', name: 'Mediation Center', active: 1 } }), 3);
    expect(bare).toEqual(FIRM);
    brandService.invalidate();
    const noSite = await branding._getBranding(makeDb({ brand: { ...BRAND, site_url: null, phone: '' } }), 3);
    expect([noSite.site_url, noSite.phone, noSite.logo_url]).toEqual(['https://firm.example', '2485550100', 'https://vmc.example/logo.svg']);
  });

  test('an id naming no row, and a brands read that fails: the firm\'s answer', async () => {
    expect(await branding._getBranding(makeDb(), 99)).toEqual(FIRM);
    const err = quietErrors();
    expect(await branding._getBranding(makeDb({ brandThrows: true }), 3)).toEqual(FIRM);
    expect(err.mock.calls.some((c) => /brand read failed/.test(String(c[0])))).toBe(true);
  });

  test('a retired brand still shows on its portal — the host row decides, not brands.active', async () => {
    expect((await branding._getBranding(makeDb({ brand: { ...BRAND, active: 0 } }), 3)).logo_url).toBe('https://vmc.example/logo.svg');
  });

  test('nothing of the brand row but those four values reaches the answer', async () => {
    const text = JSON.stringify(await branding._getBranding(makeDb(), 3));
    for (const leak of ['2487830000', 'hello@vmc.example', 'office@vmc.example', 'Mediation Center', '"slug"', 'brand_id']) {
      expect([leak, text.includes(leak)]).toEqual([leak, false]);
    }
  });
});

describe('GET /api/portal/branding', () => {
  test('REGRESSION as shipped (the seam says the firm): the firm\'s answer, the brands table never read', async () => {
    const db = makeDb();
    const res = fakeRes();
    await branding._brandingHandler(fakeReq(db, { headers: { 'x-forwarded-for': '10.11.9.1', host: 'vmc.example', 'x-original-host': 'vmc.example' }, query: { brand_id: '3' } }), res);
    expect([res.statusCode, res.body]).toEqual([200, { status: 'success', ...FIRM }]);
    expect(res.headers['Cache-Control']).toBe('public, max-age=300');
    expect(db.sql).toEqual([SETTINGS_SQL]);
  });

  test('on a brand\'s host (the seam names brand 3): the brand\'s answer, and the handler hands the seam the request', async () => {
    const seam = jest.spyOn(portalBrand, 'brandIdOf').mockReturnValue(3);
    const db = makeDb();
    const req = fakeReq(db);
    const res = fakeRes();
    await branding._brandingHandler(req, res);
    expect(seam.mock.calls).toEqual([[req]]);
    expect(res.headers['Cache-Control']).toBe('no-store');   // varies by host: no cache may keep it
    expect(res.body).toEqual({ status: 'success', logo_url: 'https://vmc.example/logo.svg', favicon_url: 'https://vmc.example/icon.png',
      logo_href: null, site_url: 'https://vmc.example/', phone: '2487832000' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('requestPin({ brandId })', () => {
  const sms = () => phoneService.sendSms.mock.calls;
  const mail = () => emailService.sendEmail.mock.calls;
  const pinOf = (text) => text.match(/(\d{6})/)[1];
  const hashPin = (pin) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(String(pin)).digest('hex');
  const storedHash = (db) => db.sql.find((s) => /^INSERT INTO portal_login_pins/.test(s)) && true;

  test('REGRESSION no brand, by text: the firm\'s message from sms_default_from, no brands statement', async () => {
    for (const extra of [{}, { brandId: null }]) {
      jest.clearAllMocks();
      const db = makeDb();
      expect(await svc.requestPin(db, { identifier: '(248) 559-2400', ip: '9.9.9.9', ...extra })).toEqual({ ok: true });
      await settle(() => sms().length > 0);
      const [, from, to, text, opts] = sms()[0];
      expect([from, to, opts]).toEqual(['2485550199', '2485592400', { sentBy: 0, purpose: 'reply' }]);
      expect(text).toBe(`Your client portal login code is ${pinOf(text)}. It expires in 10 minutes.`);
      expect(db.count(BRAND_SQL)).toBe(0);
      expect(storedHash(db)).toBe(true);
    }
  });

  test('REGRESSION no brand: the sender is asked for before requestPin answers — the firm\'s send takes no extra turn', async () => {
    const db = makeDb();
    settingsService.getSetting.mockImplementation(async (d, key) => { db.sql.push('SETTING ' + key); return '2485550199'; });
    await svc.requestPin(db, { identifier: '2485592400', ip: null });
    await settle(() => sms().length > 0);
    // as before brands: the code is stored, the sender is asked for, THEN pin_sent is logged
    const order = db.sql.filter((q) => /^(INSERT INTO portal_login_pins|SETTING |INSERT INTO portal_access_log)/.test(q)).map((q) => q.split(' ').slice(0, 3).join(' '));
    expect(order).toEqual(['INSERT INTO portal_login_pins', 'SETTING sms_default_from', 'INSERT INTO portal_access_log']);
  });

  test('REGRESSION no brand, by email: the firm\'s subject and message from portal_email_from', async () => {
    const db = makeDb();
    await svc.requestPin(db, { identifier: 'dana@example.com', ip: null });
    await settle(() => mail().length > 0);
    const m = mail()[0][1];
    expect(m).toEqual({ from: 'portal@firm.example', to: 'dana@example.com', subject: 'Your client portal login code', sent_by: 0, purpose: 'reply',
      text: `Your client portal login code is ${pinOf(m.text)}. It expires in 10 minutes.` });
    expect(db.count(BRAND_SQL)).toBe(0);
  });

  test('a brand, by text: the message names the brand and goes out from the brand\'s line; the code is the stored one', async () => {
    const db = makeDb();
    const seen = [];
    const real = db.query;
    db.query = async (text, params) => { if (/^\s*INSERT INTO portal_login_pins/.test(text)) seen.push(params[3]); return real(text, params); };
    await svc.requestPin(db, { identifier: '2485592400', ip: null, brandId: 3 });
    await settle(() => sms().length > 0);
    const [, from, to, text] = sms()[0];
    expect([from, to]).toEqual(['2487830000', '2485592400']);
    expect(text).toBe(`Your Mediation Center client portal login code is ${pinOf(text)}. It expires in 10 minutes.`);
    expect(hashPin(pinOf(text))).toBe(seen[0]);
    expect(settingsService.getSetting).not.toHaveBeenCalled();
  });

  test('a brand, by email: its subject and message from the brand\'s address — never the firm\'s portal address', async () => {
    const db = makeDb();
    await svc.requestPin(db, { identifier: 'dana@example.com', ip: null, brandId: 3 });
    await settle(() => mail().length > 0);
    const m = mail()[0][1];
    expect(m).toEqual({ from: 'hello@vmc.example', to: 'dana@example.com', subject: 'Your Mediation Center client portal login code', sent_by: 0, purpose: 'reply',
      text: `Your Mediation Center client portal login code is ${pinOf(m.text)}. It expires in 10 minutes.` });
    expect(settingsService.getSettings.mock.calls.some(([, keys]) => keys.includes('portal_email_from'))).toBe(false);
  });

  test('a brand without its own senders: the brand\'s name on the firm\'s line and the firm\'s portal address', async () => {
    const bare = { ...BRAND, sms_from: null, email_from: '  ' };
    await svc.requestPin(makeDb({ brand: bare }), { identifier: '2485592400', ip: null, brandId: 3 });
    await settle(() => sms().length > 0);
    expect([sms()[0][1], sms()[0][3].startsWith('Your Mediation Center client portal login code is ')]).toEqual(['2485550199', true]);
    brandService.invalidate();
    await svc.requestPin(makeDb({ brand: bare }), { identifier: 'dana@example.com', ip: null, brandId: 3 });
    await settle(() => mail().length > 0);
    expect([mail()[0][1].from, mail()[0][1].subject]).toEqual(['portal@firm.example', 'Your Mediation Center client portal login code']);
  });

  test('an id naming no row, a brand with no name, a brands read that fails: the firm\'s message, and the code is still sent', async () => {
    const err = quietErrors();
    for (const world of [{ brandId: 99 }, { brandId: 3, brand: { ...BRAND, name: ' ' } }, { brandId: 3, brandThrows: true }]) {
      jest.clearAllMocks();
      brandService.invalidate();
      const { brandId, ...db } = world;
      await svc.requestPin(makeDb(db), { identifier: '2485592400', ip: null, brandId });
      await settle(() => sms().length > 0);
      const [, from, , text] = sms()[0];
      expect([from, text]).toEqual(['2485550199', `Your client portal login code is ${pinOf(text)}. It expires in 10 minutes.`]);
    }
    expect(err.mock.calls.some((c) => /brand read failed, sending as the firm/.test(String(c[0])))).toBe(true);
  });

  test('a brand changes nothing about who gets a code: no match and two matches send nothing and read no brand', async () => {
    for (const contacts of [[], [{ contact_id: 7 }, { contact_id: 9 }]]) {
      const db = makeDb({ contacts });
      expect(await svc.requestPin(db, { identifier: '2485592400', ip: null, brandId: 3 })).toEqual({ ok: true });
      await new Promise((r) => setTimeout(r, 20));
      expect([sms().length, db.count(BRAND_SQL), db.sql.some((s) => /portal_login_pins/.test(s))]).toEqual([0, 0, false]);
    }
  });

  test('the brand is read in the detached send: requestPin has answered before the brands statement returns', async () => {
    const db = makeDb();
    let release;
    const gate = new Promise((r) => { release = r; });
    const real = db.query;
    db.query = async (text, params) => { if (String(text).replace(/\s+/g, ' ').trim() === BRAND_SQL) await gate; return real(text, params); };
    const out = await Promise.race([svc.requestPin(db, { identifier: '2485592400', ip: null, brandId: 3 }), new Promise((r) => setTimeout(() => r('blocked'), 1000))]);
    expect(out).toEqual({ ok: true });
    expect(sms().length).toBe(0);
    release();
    await settle(() => sms().length > 0);
  });
});

describe('POST /api/portal/request-pin hands requestPin the seam\'s brand', () => {
  const handler = () => portalAuthRoute.stack.find((l) => l.route && l.route.path === '/api/portal/request-pin').route.stack[0].handle;

  test('as shipped: brandId null; on a brand\'s host: its id', async () => {
    const spy = jest.spyOn(svc, 'requestPin').mockResolvedValue({ ok: true });
    for (const [id, stub] of [[null, false], [3, true]]) {
      spy.mockClear();
      if (stub) jest.spyOn(portalBrand, 'brandIdOf').mockReturnValue(3);
      const db = makeDb();
      const res = fakeRes();
      await handler()(fakeReq(db, { body: { identifier: '2485592400', brand_id: 5, brandId: 5 }, query: { brand_id: '5' } }), res);
      expect(res.statusCode).toBe(200);
      expect(spy.mock.calls.length).toBe(1);
      expect(spy.mock.calls[0][1].brandId).toBe(id);
      expect(spy.mock.calls[0][1].identifier).toBe('2485592400');
    }
  });
});
