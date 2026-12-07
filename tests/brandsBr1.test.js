/**
 * Brands BR1 (ref/BRANDS_DESIGN.md) — everything that needs no engine:
 *
 *   1. brandService.cleanField — what a brand field may hold.
 *   2. routes/api.brands.js — reads for any staff, writes behind firm.settings
 *      (the REAL router, requireAuth and capabilities; a scripted req.db).
 *   3. routes/api.bookingViews.js — brand_id on a view: null or an existing brand.
 *   4. The stamp and the carry: createAppt binds brand_id LAST (bind 17, 0..16
 *      unmoved), the booking widget hands over its view's brand, and both
 *      successor paths (rescheduleAppt, the manage-page rebook) hand over the
 *      PREDECESSOR's — never the view's current brand.
 *
 * The service's SQL and the migration run on the engine in
 * tests/brands.mysql.test.js (gated).
 *
 * Run:  npx jest tests/brandsBr1.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = 'brands-br1-test-secret';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

function request(app, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: Object.assign(payload ? { 'content-type': 'application/json' } : {}, headers) }, (res) => {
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

// ─── 1. cleanField ──────────────────────────────────────────────────────────
describe('brandService.cleanField', () => {
  const { cleanField } = require('../services/brandService')._test;
  const refused = (f, v) => { try { cleanField(f, v); return null; } catch (e) { return e.status; } };

  test.each([['vmc'], ['mich-tax-prep'], ['a'], ['a1'], ['x'.repeat(60)]])('slug %s is accepted', (s) => {
    expect(cleanField('slug', s)).toBe(s);
  });
  test.each([[''], [null], ['VMC'], ['-vmc'], ['vmc-'], ['v mc'], ['v_mc'], ['x'.repeat(61)]])('slug %j is refused', (s) => {
    expect(refused('slug', s)).toBe(400);
  });

  test('name is required and trimmed', () => {
    expect(cleanField('name', '  VMC ')).toBe('VMC');
    expect(refused('name', '   ')).toBe(400);
    expect(refused('name', 'x'.repeat(151))).toBe(400);
  });

  test('every override blanks to null — "inherit the firm", never an empty string', () => {
    for (const f of ['logo_url', 'phone', 'site_url', 'email', 'postal_address', 'sms_from', 'email_from',
      'manage_cancel_template', 'manage_reschedule_template', 'manage_fallback_url', 'public_url', 'favicon_url']) {
      expect([f, cleanField(f, '')]).toEqual([f, null]);
      expect([f, cleanField(f, null)]).toEqual([f, null]);
    }
    expect(cleanField('postal_address', ['', '  '])).toBeNull();
    expect(cleanField('manage_cancel_template', '   ')).toBeNull();
  });

  test('phone and sms_from store ten digits, as phone_lines.phone_number does', () => {
    expect(cleanField('sms_from', '(248) 783-2000')).toBe('2487832000');
    expect(cleanField('phone', '+1 248.783.2000')).toBe('2487832000');
    expect(refused('sms_from', '783-2000')).toBe(400);
    expect(refused('phone', '22487832000')).toBe(400);
  });

  test('public_url is an https origin and nothing else; the trailing slash goes', () => {
    expect(cleanField('public_url', 'https://virtualmediationcenter.com/')).toBe('https://virtualmediationcenter.com');
    for (const v of ['http://x.example', 'https://x.example/book', 'https://x.example/?a=1', 'https://u:p@x.example', 'x.example', 'javascript:alert(1)']) {
      expect([v, refused('public_url', v)]).toEqual([v, 400]);
    }
  });

  test('the other URLs are http(s) only', () => {
    expect(cleanField('logo_url', 'http://x.example/l.png')).toBe('http://x.example/l.png');
    for (const f of ['logo_url', 'site_url', 'favicon_url']) {
      expect([f, refused(f, 'javascript:alert(1)')]).toEqual([f, 400]);
      expect([f, refused(f, 'data:text/html,x')]).toEqual([f, 400]);
    }
  });

  test('emails are lower-cased; a non-address is refused', () => {
    expect(cleanField('email_from', 'Office@VMC.Example')).toBe('office@vmc.example');
    for (const v of ['office', 'a@b', 'a b@c.example', 'Name <a@b.example>']) expect([v, refused('email', v)]).toEqual([v, 400]);
  });

  test('manage_fallback_url keeps the setting\'s one shape, {url, button_text}', () => {
    expect(cleanField('manage_fallback_url', '{"url":"https://x.example/book","button_text":" Book ","x":1}'))
      .toEqual({ url: 'https://x.example/book', button_text: 'Book' });
    expect(cleanField('manage_fallback_url', { url: 'https://x.example/book' })).toEqual({ url: 'https://x.example/book' });
    expect(refused('manage_fallback_url', '{not json')).toBe(400);
    expect(refused('manage_fallback_url', ['https://x.example'])).toBe(400);
    expect(refused('manage_fallback_url', { url: 'javascript:alert(1)' })).toBe(400);
  });

  test('active is true or false — anything else is refused, never read as "retire"', () => {
    expect([true, 1, '1'].map((v) => cleanField('active', v))).toEqual([1, 1, 1]);
    expect([false, 0, '0'].map((v) => cleanField('active', v))).toEqual([0, 0, 0]);
    for (const v of [null, undefined, 'true', 'yes', '', 2, {}]) expect([v, refused('active', v)]).toEqual([v, 400]);
  });

  test('a URL is stored as the parser serializes it: a quote or a space cannot break out of an attribute', () => {
    const v = cleanField('logo_url', 'https://x.example/a"b c.png');
    expect(v).toBe('https://x.example/a%22b%20c.png');
    expect(cleanField('manage_fallback_url', { url: 'https://x.example/b"k' }).url).not.toMatch(/"/);
  });

  test('a template keeps its text exactly (leading space, placeholders)', () => {
    expect(cleanField('manage_cancel_template', ' Hi {{contacts.contact_fname}} ')).toBe(' Hi {{contacts.contact_fname}} ');
    expect(refused('manage_reschedule_template', 'x'.repeat(2001))).toBe(400);
  });
});

// ─── 1b. the service's refusals, on a scripted db (CI has no engine) ─────────
describe('brandService writes — what it refuses before or instead of writing', () => {
  const brandService = require('../services/brandService');
  function makeDb({ line, cred, exists = true, dup = false } = {}) {
    const calls = [];
    const query = async (sql, params = []) => {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: norm, params });
      if (/FROM phone_lines WHERE phone_number = \?/.test(norm)) return [line ? [line] : []];
      if (/FROM email_credentials WHERE email = \?/.test(norm)) return [cred ? [{ id: 1 }] : []];
      if (/^SELECT id FROM brands WHERE id = \?/.test(norm)) return [exists ? [{ id: params[0] }] : []];
      if (/^SELECT \* FROM brands WHERE id = \?/.test(norm)) return [[{ id: params[0], slug: 'vmc', name: 'VMC', active: 1 }]];
      if (/^(INSERT INTO|UPDATE) brands/.test(norm)) {
        if (dup) throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
        return [{ insertId: 1, affectedRows: 1 }];
      }
      throw new Error('unscripted query: ' + norm);
    };
    return { calls, query, writes: () => calls.filter((c) => /^(INSERT INTO|UPDATE) brands/.test(c.sql)) };
  }
  const LIVE = { active: 1, credential_id: 9 };

  test.each([
    ['an unknown line', undefined, /not one of the phone lines/],
    ['an inactive line', { active: 0, credential_id: 9 }, /inactive phone line/],
    ['a line with no credential', { active: 1, credential_id: null }, /no credential/],
  ])('sms_from on %s → 400, on create and on update, nothing written', async (_n, line, msg) => {
    for (const run of [(db) => brandService.create(db, { slug: 'vmc', name: 'VMC', sms_from: '2487832000' }, 5),
      (db) => brandService.update(db, 1, { sms_from: '2487832000' }, 5)]) {
      const db = makeDb({ line });
      await expect(run(db)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(msg) });
      expect(db.writes()).toHaveLength(0);
    }
  });

  test('email_from without sending credentials → 400, nothing written; with them, and a live line, it writes', async () => {
    let db = makeDb({ line: LIVE });
    await expect(brandService.create(db, { slug: 'vmc', name: 'VMC', email_from: 'office@vmc.example' }, 5))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no sending credentials/) });
    expect(db.writes()).toHaveLength(0);
    db = makeDb({ line: LIVE, cred: true });
    await brandService.create(db, { slug: 'vmc', name: 'VMC', email_from: 'office@vmc.example', sms_from: '2487832000' }, 5);
    expect(db.writes()).toHaveLength(1);
    expect(db.calls.find((c) => /FROM phone_lines/.test(c.sql)).params).toEqual(['2487832000']);
  });

  test('a duplicate slug is a 409 on create and on update — not a 500', async () => {
    await expect(brandService.create(makeDb({ dup: true }), { slug: 'vmc', name: 'VMC' }, 5)).rejects.toMatchObject({ status: 409 });
    await expect(brandService.update(makeDb({ dup: true }), 1, { slug: 'vmc' }, 5)).rejects.toMatchObject({ status: 409 });
  });

  test('update: an unknown brand is a 404 and no UPDATE runs; an empty patch or a bad id is a 400', async () => {
    const db = makeDb({ exists: false });
    await expect(brandService.update(db, 7, { name: 'X' }, 5)).rejects.toMatchObject({ status: 404 });
    expect(db.writes()).toHaveLength(0);
    await expect(brandService.update(makeDb(), 1, { nonsense: 1 }, 5)).rejects.toMatchObject({ status: 400 });
    await expect(brandService.update(makeDb(), 'abc', { name: 'X' }, 5)).rejects.toMatchObject({ status: 400 });
  });

  test('a json field is bound as JSON text, a cleared one as NULL', async () => {
    const db = makeDb();
    await brandService.update(db, 1, { postal_address: ['1 Main St', 'Southfield, MI'], manage_fallback_url: '' }, 5);
    expect(db.writes()[0].sql).toBe('UPDATE brands SET postal_address = ?, manage_fallback_url = ?, updated_by = ? WHERE id = ?');
    expect(db.writes()[0].params).toEqual(['["1 Main St","Southfield, MI"]', null, 5, 1]);
  });
});

// ─── 2. the route's gate ────────────────────────────────────────────────────
describe('routes/api.brands.js — any staff reads, firm.settings writes', () => {
  const SECRET = process.env.JWT_SECRET;
  const bearer = (claims) => ({ authorization: 'Bearer ' + jwt.sign(Object.assign(
    { sub: 5, username: 'sb', user_type: 'staff', user_auth: 'authorized', aud: 'staff', ver: 1 }, claims), SECRET, { expiresIn: '1h' }) });
  let calls;
  const ROW = { id: 1, slug: 'vmc', name: 'VMC', active: 1, postal_address: null, manage_fallback_url: null };
  function app() {
    calls = [];
    const query = async (sql, params) => {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: norm, params: params || [] });
      if (/jwt_api_audit_log/.test(norm)) return [{ affectedRows: 1 }];
      if (/FROM api_keys WHERE key_hash/.test(norm)) return [[]];
      if (/^SELECT \* FROM brands ORDER BY/.test(norm)) return [[ROW]];
      if (/^SELECT \* FROM brands WHERE id = \?/.test(norm)) return [[ROW]];
      if (/^SELECT id FROM brands WHERE id = \?/.test(norm)) return [[{ id: 1 }]];
      if (/^INSERT INTO brands/.test(norm)) return [{ insertId: 1, affectedRows: 1 }];
      if (/^UPDATE brands SET/.test(norm)) return [{ affectedRows: 1 }];
      throw new Error('unscripted query: ' + norm);
    };
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => { req.db = { query }; next(); });
    a.use(require('../routes/api.brands'));
    return a;
  }
  const brandWrites = () => calls.filter((c) => /^(INSERT INTO|UPDATE) brands/.test(c.sql));
  beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); require('../services/brandService').invalidate(); });
  afterEach(() => jest.restoreAllMocks());

  test('a plain staff JWT lists and reads', async () => {
    const l = await request(app(), 'GET', '/api/brands', { headers: bearer({ roles: ['staff'] }) });
    expect([l.status, l.body.brands.map((b) => b.slug)]).toEqual([200, ['vmc']]);
    const g = await request(app(), 'GET', '/api/brands/1', { headers: bearer({ roles: ['staff'] }) });
    expect([g.status, g.body.brand.slug]).toEqual([200, 'vmc']);
  });

  for (const roles of [['staff'], ['staff', 'attorney'], ['form_dev'], []]) {
    test(`roles ${JSON.stringify(roles)}: POST and PATCH → 403, nothing written`, async () => {
      const p = await request(app(), 'POST', '/api/brands', { headers: bearer({ roles }), body: { slug: 'x', name: 'X' } });
      expect(p.status).toBe(403);
      expect(brandWrites()).toHaveLength(0);
      const u = await request(app(), 'PATCH', '/api/brands/1', { headers: bearer({ roles }), body: { name: 'Y' } });
      expect(u.status).toBe(403);
      expect(brandWrites()).toHaveLength(0);
    });
  }

  for (const roles of [['admin'], ['it'], ['su']]) {
    test(`role ${roles[0]}: POST and PATCH go through, stamped with the caller`, async () => {
      const p = await request(app(), 'POST', '/api/brands', { headers: bearer({ roles }), body: { slug: 'vmc', name: 'VMC' } });
      expect(p.status).toBe(200);
      const ins = brandWrites()[0];
      expect(ins.sql).toMatch(/^INSERT INTO brands \(slug, name, active, .*created_by, updated_by\)/);
      expect(ins.params.slice(-2)).toEqual([5, 5]);
      const u = await request(app(), 'PATCH', '/api/brands/1', { headers: bearer({ roles }), body: { name: 'Y' } });
      expect(u.status).toBe(200);
      const upd = brandWrites()[0];
      expect(upd.sql).toBe('UPDATE brands SET name = ?, updated_by = ? WHERE id = ?');
      expect(upd.params).toEqual(['Y', 5, 1]);
    });
  }

  test('no credentials, or a portal token → 401', async () => {
    expect((await request(app(), 'GET', '/api/brands')).status).toBe(401);
    expect((await request(app(), 'POST', '/api/brands', { body: { slug: 'x', name: 'X' } })).status).toBe(401);
    expect((await request(app(), 'GET', '/api/brands', { headers: bearer({ aud: 'contact' }) })).status).toBe(401);
  });

  test('a bad field is a 400 with the field\'s message; there is no DELETE route', async () => {
    const r = await request(app(), 'POST', '/api/brands', { headers: bearer({ roles: ['admin'] }), body: { slug: 'Bad Slug', name: 'X' } });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/^Slug must be/);
    expect(brandWrites()).toHaveLength(0);
    expect(read('routes', 'api.brands.js')).not.toMatch(/router\.delete\(/);
  });
});

// ─── 3. brand_id on a booking view ──────────────────────────────────────────
describe('routes/api.bookingViews.js — brand_id', () => {
  let app, calls, brandIds, viewRow;
  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
    jest.doMock('../services/calendarTypeService', () => ({ getType: jest.fn(async (_db, k) => (k === 'mediation' ? { type_key: 'mediation' } : null)) }));
    const query = async (sql, params = []) => {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: norm, params });
      if (/^SELECT user FROM users WHERE user IN/.test(norm)) return [[{ user: 1 }]];
      if (/^SELECT id FROM brands WHERE id = \?/.test(norm)) return [brandIds.includes(Number(params[0])) ? [{ id: params[0] }] : []];
      if (/^SELECT \* FROM booking_views WHERE id = \?/.test(norm)) return [[viewRow]];
      if (/^INSERT INTO booking_views/.test(norm)) return [{ insertId: 9, affectedRows: 1 }];
      if (/^UPDATE booking_views SET/.test(norm)) return [{ affectedRows: 1 }];
      throw new Error('unscripted query: ' + norm);
    };
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = { query }; next(); });
    app.use(require('../routes/api.bookingViews'));
  });
  // doMock registrations outlive jest.resetModules — hand the real modules back.
  afterAll(() => { jest.dontMock('../lib/auth.jwtOrApiKey'); jest.dontMock('../services/calendarTypeService'); });
  beforeEach(() => {
    calls = []; brandIds = [3];
    viewRow = { id: 4, slug: 'fr-mediate', active: 1, provider_mode: 'fixed_one', provider_ids: [1], appt_type: 'Mediation',
      type_key: 'mediation', appt_length: 30, platform: 'Zoom', title: 'Book', brand_id: 3 };
  });
  const NEW = { slug: 'm', provider_mode: 'fixed_one', provider_ids: [1], appt_type: 'Mediation', type_key: 'mediation', appt_length: 30, title: 'Book' };
  const write = (re) => calls.find((c) => re.test(c.sql));
  const bound = (c, col) => {
    const m = /^INSERT INTO booking_views \(([^)]*)\)/.exec(c.sql);
    const cols = m ? m[1].split(',').map((s) => s.trim()) : /SET (.*) WHERE/.exec(c.sql)[1].split(',').map((s) => s.trim().replace(/ = \?$/, ''));
    return c.params[cols.indexOf(col)];
  };

  test('a view created without one is the firm\'s: brand_id binds NULL, and the brands table is not read', async () => {
    const r = await request(app, 'POST', '/api/booking-views', { body: NEW });
    expect(r.status).toBe(200);
    expect(bound(write(/^INSERT INTO booking_views/), 'brand_id')).toBeNull();
    expect(calls.some((c) => /FROM brands/.test(c.sql))).toBe(false);
  });

  test('an existing brand is stored', async () => {
    const r = await request(app, 'POST', '/api/booking-views', { body: { ...NEW, brand_id: '3' } });
    expect(r.status).toBe(200);
    expect(bound(write(/^INSERT INTO booking_views/), 'brand_id')).toBe(3);
  });

  test.each([[99, /brand_id 99 does not exist/], ['abc', /positive integer or null/], [0, /positive integer or null/], [-1, /positive integer or null/]])(
    'brand_id %j is a 400 and nothing is written', async (v, msg) => {
      const r = await request(app, 'POST', '/api/booking-views', { body: { ...NEW, brand_id: v } });
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(msg);
      expect(write(/^INSERT INTO booking_views/)).toBeUndefined();
    });

  test('a PATCH that does not mention brand_id keeps the stored one; null clears it', async () => {
    let r = await request(app, 'PATCH', '/api/booking-views/4', { body: { title: 'New title' } });
    expect(r.status).toBe(200);
    expect(bound(write(/^UPDATE booking_views SET/), 'brand_id')).toBe(3);
    calls = [];
    r = await request(app, 'PATCH', '/api/booking-views/4', { body: { brand_id: null } });
    expect(r.status).toBe(200);
    expect(bound(write(/^UPDATE booking_views SET/), 'brand_id')).toBeNull();
  });
});

// ─── 4. the stamp and the carry ─────────────────────────────────────────────
describe('createAppt stamps brand_id; a successor carries its predecessor\'s', () => {
  let apptService, calendarTypeService;
  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
    jest.doMock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
    jest.doMock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
    jest.doMock('../services/gcalService', () => ({
      createEvent: jest.fn(async () => ({ id: 'gcal-evt-1' })), deleteEvent: jest.fn(async () => ({})),
      _resolveTarget: jest.fn(async () => ({ calendarId: 'firm@example.com' })),
    }));
    jest.doMock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 1 })) }));
    jest.doMock('../services/logService', () => ({ createLogEntry: jest.fn(async () => ({ log_id: 1 })) }));
    jest.doMock('../services/resolverService', () => ({ resolve: jest.fn(async (s) => s) }));
    jest.doMock('../lib/sequenceEngine', () => ({
      cancelSequences: jest.fn(async () => ({})), cancelByApptId: jest.fn(async () => ({})), enrollContact: jest.fn(async () => ({})),
    }));
    jest.doMock('../services/hookService', () => ({ executeHook: jest.fn(async () => ({})) }));
    jest.doMock('../lib/domainEvents', () => ({
      emit: jest.fn(() => Promise.resolve()), buildChanges: jest.fn(() => ({})), runAsAction: (_r, fn) => fn(), MAX_DEPTH: 4,
    }));
    jest.doMock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));
    apptService = require('../services/apptService');
    calendarTypeService = require('../services/calendarTypeService');
    calendarTypeService._primeCache(require('./fixtures/calendar_item_types.seed.json'));
  });
  const MOCKED = ['../services/settingsService', '../services/phoneService', '../services/emailService', '../services/gcalService',
    '../services/taskService', '../services/logService', '../services/resolverService', '../lib/sequenceEngine',
    '../services/hookService', '../lib/domainEvents', '../lib/alerting'];
  afterAll(() => { calendarTypeService.invalidate(); for (const m of MOCKED) jest.dontMock(m); });
  beforeEach(() => {
    jest.clearAllMocks();
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  function makeDb(seed = []) {
    const rows = new Map(seed.map((r) => [Number(r.appt_id), { ...r }]));
    const inserts = [];
    let next = 900;
    const handler = async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO appts/i.test(flat)) {
        const id = ++next;
        inserts.push({ sql: flat, params });
        rows.set(id, { appt_id: id, appt_client_id: params[0], appt_status: 'Scheduled' });
        return [{ insertId: id, affectedRows: 1 }];
      }
      if (/^SELECT \* FROM appts WHERE appt_id/i.test(flat)) { const r = rows.get(Number(params[0])); return [r ? [r] : []]; }
      if (/^SELECT appt_client_id, appt_case_id, appt_type, appt_date/i.test(flat)) { const r = rows.get(Number(params[0])); return [r ? [r] : []]; }
      if (/^UPDATE appts SET appt_status = 'Rescheduled'/i.test(flat)) { const r = rows.get(Number(params[1])); if (r) r.appt_status = 'Rescheduled'; return [{ affectedRows: 1 }]; }
      if (/^UPDATE appts SET appt_gcal(_user)? = \?/i.test(flat)) return [{ affectedRows: 1 }];
      if (/^SELECT contact_name, contact_email FROM contacts/i.test(flat)) return [[{ contact_name: 'C', contact_email: 'c@example.test' }]];
      // The view's CURRENT brand is 8 — a successor must not pick it up.
      if (/FROM booking_views WHERE id = \?/i.test(flat)) return [[{ slug: 'mediate', source_tag: null, hook_id: null, brand_id: 8 }]];
      return [[]];
    };
    const conn = { query: handler, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, destroy: () => {} };
    return { rows, inserts, query: handler, getConnection: async () => conn, withTransaction: async (fn) => fn(conn) };
  }
  const bindIndexOf = (sql, col) => {
    const cols = /\(([^)]*)\) VALUES/i.exec(sql)[1].split(',').map((c) => c.trim());
    const vals = /VALUES \(([^)]*)\)/i.exec(sql)[1].split(',').map((c) => c.trim());
    const i = cols.indexOf(col); if (i < 0) throw new Error(col + ' not a column');
    if (vals[i] !== '?') throw new Error(col + ' is not bound');
    return vals.slice(0, i).filter((v) => v === '?').length;
  };
  const NEW = { contact_id: 77, case_id: '', appt_length: 30, appt_type: 'Mediation', appt_platform: 'Zoom', appt_date: '2027-03-01 10:00:00', appt_with: 1 };
  const old = (over) => ({ appt_id: 501, appt_client_id: 77, appt_case_id: '', appt_type: 'Mediation', type_key: 'mediation', appt_length: 30,
    appt_platform: 'Zoom', appt_date: '2027-03-01 10:00:00', appt_status: 'Scheduled', appt_with: 1, appt_note: '', appt_gcal: '', appt_gcal_user: null,
    appt_view_id: 5, appt_source: null, appt_link_type: null, appt_link_id: null, rescheduled_from_appt_id: null, ...over });

  test('brand_id is the LAST bound column — bind 17; appt_view_id, lineage and type_key stay at 12, 13, 14', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...NEW, appt_view_id: 5, brand_id: 3 });
    const { sql, params } = db.inserts[0];
    expect(bindIndexOf(sql, 'brand_id')).toBe(17);
    expect(params).toHaveLength(18);
    expect(params[17]).toBe(3);
    expect([bindIndexOf(sql, 'appt_view_id'), bindIndexOf(sql, 'rescheduled_from_appt_id'), bindIndexOf(sql, 'type_key')]).toEqual([12, 13, 14]);
    expect(params[12]).toBe(5);
  });

  test('no brand handed over → NULL, even when the appt came through a branded view (never derived here)', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...NEW, appt_view_id: 5 });
    expect(db.inserts[0].params[17]).toBeNull();
  });

  test.each([[undefined], [null], [''], [0], [-2], ['abc'], [1.5]])('brand_id %j stores NULL, never 0', async (v) => {
    const db = makeDb();
    await apptService.createAppt(db, { ...NEW, brand_id: v });
    expect(db.inserts[0].params[17]).toBeNull();
  });

  test('a numeric string is the integer', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...NEW, brand_id: '3' });
    expect(db.inserts[0].params[17]).toBe(3);
  });

  test('rescheduleAppt: the successor carries the predecessor\'s brand, not the view\'s current one', async () => {
    const db = makeDb([old({ brand_id: 3 })]);
    await apptService.rescheduleAppt(db, { appt_id: 501, newDate: '2027-03-10 14:00' });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0].params[17]).toBe(3);
    expect(db.inserts[0].params[13]).toBe(501);
  });

  test('rescheduleAppt: an unbranded predecessor stays unbranded although its view has since been given a brand', async () => {
    const db = makeDb([old({ brand_id: null })]);
    await apptService.rescheduleAppt(db, { appt_id: 501, newDate: '2027-03-10 14:00' });
    expect(db.inserts[0].params[17]).toBeNull();
  });
});

describe('the manage-page rebook carries the canceled row\'s brand', () => {
  let server, base, apptService, lastSelect, apptRow;
  const TOKEN = 'a'.repeat(32);
  const tomorrow10 = () => {
    const { DateTime } = require('luxon');
    return DateTime.now().setZone('America/Detroit').plus({ days: 1 }).set({ hour: 10, minute: 0 }).toFormat('yyyy-MM-dd HH:mm');
  };
  // Project the stored row to the columns the SELECT names as `a.<col>`, the
  // way a real SELECT behaves: a column dropped from the SQL is absent here.
  function project(sql, row) {
    const cols = [...String(sql).matchAll(/\ba\.([a-z_]+)/g)].map((m) => m[1]);
    const out = {};
    for (const c of cols) if (c in row) out[c] = row[c];
    out.appt_start = row.appt_date; out.contact_fname = 'C'; out.user_real_name = 'Stuart'; out.user_name = 'ss';
    return out;
  }
  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../services/availabilityService', () => ({ getSlots: jest.fn(async (_c, { providerIds }) => ({ [providerIds[0]]: [tomorrow10()] })) }));
    jest.doMock('../services/apptService', () => ({
      createAppt: jest.fn(async () => ({ appt_id: 777 })), rescheduleAppt: jest.fn(async () => ({ new_appt_id: 778 })),
      insertApptLog: jest.fn(async () => ({})), cancelAppt: jest.fn(async () => ({})),
    }));
    jest.doMock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({
      manage_allow_cancel: '1', manage_allow_reschedule: '1', manage_allow_rebook: '1', manage_cutoff_min: '0', manage_horizon_days: '30',
    })) }));
    jest.doMock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
    jest.doMock('../services/resolverService', () => ({ resolve: jest.fn(async (s) => s) }));
    jest.doMock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));
    apptService = require('../services/apptService');
    const handler = async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      if (/FROM appts a .*WHERE a\.appt_manage_token = \?/i.test(flat)) { lastSelect = flat; return [params[0] === TOKEN ? [project(flat, apptRow)] : []]; }
      if (/^SELECT GET_LOCK/i.test(flat)) return [[{ lockAcquired: 1 }]];
      if (/^SELECT RELEASE_LOCK/i.test(flat)) return [[{ r: 1 }]];
      if (/^SELECT appt_status FROM appts WHERE appt_id/i.test(flat)) return [[{ appt_status: apptRow.appt_status }]];
      if (/^SELECT appt_manage_token FROM appts/i.test(flat)) return [[{ appt_manage_token: 'b'.repeat(32) }]];
      // BR2: the manage settings are read for the appointment's brand. No such row here → the firm's.
      if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/i.test(flat)) return [[]];
      throw new Error('unrouted SQL: ' + flat.slice(0, 80));
    };
    const db = { query: handler, getConnection: async () => ({ query: handler, release: () => {} }) };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/manage'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    for (const m of ['../services/availabilityService', '../services/apptService', '../services/settingsService',
      '../services/phoneService', '../services/resolverService', '../lib/alerting']) jest.dontMock(m);
  });
  let ipN = 0;
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    apptRow = { appt_id: 501, appt_client_id: 77, appt_case_id: '', appt_status: 'Canceled', appt_type: 'Mediation', appt_platform: 'Zoom',
      appt_length: 30, appt_with: 1, appt_view_id: 5, appt_source: null, brand_id: 3, appt_date: '2027-03-01 10:00' };
  });
  afterEach(() => jest.restoreAllMocks());
  const post = () => fetch(`${base}/api/m/${TOKEN}/reschedule`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.8.0.${++ipN}` }, body: JSON.stringify({ start: tomorrow10() }),
  });

  test('createAppt is handed the loaded row\'s brand_id, and the SELECT names a.brand_id', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(apptService.createAppt.mock.calls[0][1]).toMatchObject({ appt_view_id: 5, brand_id: 3, hook_event: 'rebooked' });
    expect(lastSelect).toMatch(/\ba\.brand_id\b/);
  });

  test('an unbranded row rebooks with brand_id null — the key present, never undefined', async () => {
    apptRow.brand_id = null;
    await post();
    const arg = apptService.createAppt.mock.calls[0][1];
    expect('brand_id' in arg).toBe(true);
    expect(arg.brand_id).toBeNull();
  });
});

describe('POST /api/appts — a request body cannot stamp a brand', () => {
  let app, apptService;
  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { userId: 5 }; next(); });
    jest.doMock('../services/apptService', () => ({ createAppt: jest.fn(async () => ({ appt_id: 900 })) }));
    apptService = require('../services/apptService');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = { query: async () => { throw new Error('no query expected'); } }; next(); });
    app.use(require('../routes/api.appts'));
  });
  afterAll(() => { jest.dontMock('../lib/auth.jwtOrApiKey'); jest.dontMock('../services/apptService'); });
  beforeEach(() => jest.clearAllMocks());

  test.each([[3], ['3'], [true], [[3]]])('brand_id %j in the body reaches createAppt as null', async (v) => {
    const r = await request(app, 'POST', '/api/appts', { body: { contact_id: 77, appt_date: '2027-03-01 10:00:00', appt_length: 30, brand_id: v } });
    expect(r.status).toBe(200);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    const arg = apptService.createAppt.mock.calls[0][1];
    expect(arg).toMatchObject({ contact_id: 77, source: 'staff', actingUserId: 5 });
    expect(arg.brand_id).toBeNull();
  });
});

describe('the booking widget hands createAppt its view\'s brand', () => {
  test('routes/booking.js passes view.brand_id beside appt_view_id', () => {
    const m = /apptService\.createAppt\(db, \{[\s\S]*?appt_view_id:\s+view\.id,[\s\S]*?\}\);/.exec(read('routes', 'booking.js'));
    expect(m).not.toBeNull();
    expect(m[0]).toMatch(/brand_id:\s+view\.brand_id \?\? null,/);
  });
});
