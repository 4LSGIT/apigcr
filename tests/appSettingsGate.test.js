// tests/appSettingsGate.test.js
//
/**
 * The firm.settings gate on app-settings writes — access-control arc A4
 * (routes/api.appSettings.js; ref/ACCESS_CONTROL_DESIGN.md §3.2–3, §3.6,
 * §8 Q3). The first staff-route mount of requireAuth.
 *
 * Since the settings arc (2026-10) the capability is decided PER KEY in the
 * handler (lib/settingsRegistry.js: fe-firm_phone is a firm key, so
 * firm.settings), after a requireAuth({ audience:'staff', allowApiKey:true })
 * mount; the per-key rules are tests/appSettingsRegistry.test.js. This file
 * keeps the A4 matrix on one firm key.
 *
 * WHAT IS LOCKED
 *   - PUT /api/app-settings/:key and POST /api/app-settings: staff / attorney
 *     / form_dev JWTs → 403 naming the permission, and no app_settings query
 *     runs; admin / it / su → through. The legacy 'authorized - SU' string
 *     alone → 403 since A2b (a claim, not a credential).
 *   - x-api-key callers pass (machine trust, Q3): PUT writes; POST still
 *     refuses them in its own handler (automation never mints keys).
 *   - Portal (aud:'contact') token / no credentials → 401 on writes.
 *   - GET stays on jwtOrApiKey: a plain staff JWT reads.
 *   - Audit parity: a denied write leaves a jwt_api_audit_log row
 *     (auth_type 'jwt', status 'unauthorized'), as the role gate does — beside
 *     the mount's 'authorized' row, since the refusal is the handler's.
 *
 * HARNESS: the REAL router, requireAuth, jwtOrApiKey, capabilities and
 * lib/withTransaction on an in-process express app (as
 * tests/formrender.extappearance.test.js), with a regex-scripted req.db. Nothing
 * is mocked; the internal api key comes from env INTERNAL_API_KEY via
 * firmConfig's env fallback (firmConfig never opens a DB under jest).
 *
 * Run: npx jest tests/appSettingsGate.test.js
 */
'use strict';

process.env.JWT_SECRET = 'app-settings-a4-test-secret';
process.env.INTERNAL_API_KEY = 'yci_app_settings_a4_internal';

const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const { withTransaction } = require('../lib/withTransaction');

const SECRET = process.env.JWT_SECRET;
const flush = () => new Promise(r => setImmediate(r));

// ─────────────────────────────────────────────────────────────────────────────
// Harness
// ─────────────────────────────────────────────────────────────────────────────

function makeDb() {
  const calls = [];
  const row = { key: 'fe-firm_phone', value: '555-0100', is_secret: 0, is_editable: 1, type: 'phone', updated_at: '2026-10-14' };
  const query = async (sql, params) => {
    const norm = String(sql).replace(/\s+/g, ' ').trim();
    calls.push({ sql: norm, params: params || [] });
    if (/jwt_api_audit_log/.test(norm)) return [{ affectedRows: 1 }];
    if (/FROM api_keys WHERE key_hash/.test(norm)) return [[]];
    if (/^UPDATE app_settings/.test(norm)) return [{ affectedRows: 1 }];
    if (/^INSERT INTO app_settings/.test(norm)) return [{ affectedRows: 1 }];
    if (/FROM app_settings WHERE `key` IN \(\?\)/.test(norm)) return [[row]];   // GET
    if (/FROM app_settings WHERE `key` = \?/.test(norm)) {
      return [norm.includes('`key` = ? FOR UPDATE') || params[0] === row.key ? [row] : []];
    }
    throw new Error('unscripted query: ' + norm);
  };
  const db = {
    calls,
    query,
    getConnection: async () => ({ query, beginTransaction: async () => {}, commit: async () => {},
      rollback: async () => {}, release: () => {}, destroy: () => {} }),
  };
  db.withTransaction = (fn, opts) => withTransaction(db, fn, opts);
  return db;
}

function appWith(db) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.appSettings'));
  return app;
}

function call(method, urlPath, { headers = {}, body } = {}) {
  const db = makeDb();
  const app = appWith(db);
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        port: server.address().port, path: urlPath, method,
        headers: Object.assign(payload ? { 'content-type': 'application/json' } : {}, headers),
      }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          server.closeAllConnections(); server.close();
          resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), db });
        });
      });
      // bounded: a route that never answers fails the test and frees the port, it does not hang the run
      req.setTimeout(4000, () => req.destroy(new Error(`no answer from ${method} ${urlPath} in 4 s`)));
      req.on('error', (e) => { server.closeAllConnections(); server.close(); reject(e); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

const tok = (claims = {}) => jwt.sign(Object.assign(
  { sub: 5, username: 'sb', user_type: 'staff', user_auth: 'authorized', aud: 'staff', ver: 1 },
  claims), SECRET, { expiresIn: '1h' });
const bearer = (claims) => ({ authorization: 'Bearer ' + tok(claims) });

const settingsQueries = db => db.calls.filter(c => /app_settings/.test(c.sql));
const writes = db => db.calls.filter(c => /^(UPDATE app_settings SET|INSERT INTO app_settings \()/.test(c.sql));
const versioned = db => db.calls.filter(c => /^INSERT INTO app_settings_versions/.test(c.sql));

const PUT = (headers) => call('PUT', '/api/app-settings/fe-firm_phone',
  { headers, body: { value: '555-0199' } });
const POST = (headers) => call('POST', '/api/app-settings',
  { headers, body: { key: 'new_knob', value: 'x' } });

// ─────────────────────────────────────────────────────────────────────────────
// Denied: non-holders
// ─────────────────────────────────────────────────────────────────────────────

describe('non-holders are refused before any app_settings query', () => {
  for (const roles of [['staff'], ['staff', 'attorney'], ['form_dev'], []]) {
    test(`roles ${JSON.stringify(roles)}: PUT → 403, no app_settings query`, async () => {
      const r = await PUT(bearer({ roles }));
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ status: 'error', message: 'Changing Firm phone needs the firm.settings permission' });
      expect(settingsQueries(r.db)).toHaveLength(0);
    });

    test(`roles ${JSON.stringify(roles)}: POST → 403, no app_settings query`, async () => {
      const r = await POST(bearer({ roles }));
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ status: 'error', message: 'Creating a setting needs the firm.settings permission' });
      expect(settingsQueries(r.db)).toHaveLength(0);
    });
  }

  test('legacy non-SU token (no roles claim) → 403', async () => {
    const legacy = jwt.sign({ sub: 5, username: 'sb', user_auth: 'authorized', ver: 1 },
      SECRET, { expiresIn: '1h' });
    const r = await PUT({ authorization: 'Bearer ' + legacy });
    expect(r.status).toBe(403);
  });

  test('a denied write leaves a jwt/unauthorized audit row (role-gate parity), after the mount\'s authorized one', async () => {
    const r = await PUT(bearer({ roles: ['staff'] }));
    await flush();
    const audit = r.db.calls.filter(c => /jwt_api_audit_log/.test(c.sql));
    // (route, method, headers, query, body, ip, ua, auth_type, username, status)
    expect(audit.map(a => a.params[9])).toEqual(['authorized', 'unauthorized']);
    expect(audit[1].params[0]).toBe('/api/app-settings/fe-firm_phone');
    expect(audit[1].params[7]).toBe('jwt');
    expect(audit[1].params[8]).toBe('sb');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Allowed: firm.settings holders
// ─────────────────────────────────────────────────────────────────────────────

describe('firm.settings holders write', () => {
  const holders = {
    admin: { roles: ['admin'] },
    it: { roles: ['it'] },
    su: { roles: ['su'] },
    'admin+staff': { roles: ['staff', 'admin'] },
  };
  for (const [name, claims] of Object.entries(holders)) {
    test(`${name}: PUT → 200, row updated (and versioned)`, async () => {
      const r = await PUT(bearer(claims));
      expect(r.status).toBe(200);
      expect(r.body.status).toBe('success');
      expect(writes(r.db)).toHaveLength(1);
      expect(writes(r.db)[0].params).toEqual(['555-0199', 'fe-firm_phone']);
      expect(versioned(r.db)).toHaveLength(1);
    });

    test(`${name}: POST → 201, row inserted (and versioned)`, async () => {
      const r = await POST(bearer(claims));
      expect(r.status).toBe(201);
      expect(writes(r.db)).toHaveLength(1);
      expect(writes(r.db)[0].sql).toMatch(/^INSERT INTO app_settings \(/);
      expect(versioned(r.db)).toHaveLength(1);
    });
  }

  test("legacy 'authorized - SU' string (no roles claim) is refused PUT and POST (A2b)", async () => {
    const legacy = { authorization: 'Bearer ' + jwt.sign(
      { sub: 6, username: 'IT', user_type: 'admin', user_auth: 'authorized - SU', ver: 1 },
      SECRET, { expiresIn: '1h' }) };
    const put = await PUT(legacy);
    expect(put.status).toBe(403);
    expect(writes(put.db)).toHaveLength(0);
    const post = await POST(legacy);
    expect(post.status).toBe(403);
    expect(writes(post.db)).toHaveLength(0);
  });

  test('legacy SU string on a staff-only roles claim is refused', async () => {
    const r = await PUT(bearer({ sub: 6, username: 'IT', user_auth: 'authorized - SU', roles: ['staff'] }));
    expect(r.status).toBe(403);
  });

  test('the post-collapse SU shape (authorized + su role) writes', async () => {
    const r = await PUT(bearer({ sub: 6, username: 'IT', user_auth: 'authorized', roles: ['it', 'admin', 'form_dev', 'su'] }));
    expect(r.status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Machine keys (Q3) and authn failures
// ─────────────────────────────────────────────────────────────────────────────

describe('x-api-key callers (machine trust until Phase B)', () => {
  const internal = { 'x-api-key': process.env.INTERNAL_API_KEY };

  test('internal key: PUT passes the gate and writes', async () => {
    const r = await PUT(internal);
    expect(r.status).toBe(200);
    expect(writes(r.db)).toHaveLength(1);
  });

  test('internal key: POST passes the gate, then its handler refuses (never mints)', async () => {
    const r = await POST(internal);
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ status: 'error', message: 'Settings can only be created by a signed-in user' });
    expect(writes(r.db)).toHaveLength(0);
  });

  test('unrecognized key + staff Bearer: JWT fallthrough is gated → 403', async () => {
    const r = await PUT(Object.assign({ 'x-api-key': 'yck_not_a_real_key' }, bearer({ roles: ['staff'] })));
    expect(r.status).toBe(403);
    expect(writes(r.db)).toHaveLength(0);
  });

  test('unrecognized key + admin Bearer: JWT fallthrough passes', async () => {
    const r = await PUT(Object.assign({ 'x-api-key': 'yck_not_a_real_key' }, bearer({ roles: ['admin'] })));
    expect(r.status).toBe(200);
  });
});

describe('authn failures → 401', () => {
  const portal = { authorization: 'Bearer ' + jwt.sign({ sub: 7, aud: 'contact', ver: 1 }, SECRET, { expiresIn: '1h' }) };

  test('portal (aud:contact) token: PUT and POST 401', async () => {
    for (const r of [await PUT(portal), await POST(portal)]) {
      expect(r.status).toBe(401);
      expect(writes(r.db)).toHaveLength(0);
    }
  });

  test('no credentials: PUT and POST 401', async () => {
    expect((await PUT({})).status).toBe(401);
    expect((await POST({})).status).toBe(401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET stays ungated
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /api/app-settings stays on jwtOrApiKey', () => {
  test('plain staff JWT reads', async () => {
    const r = await call('GET', '/api/app-settings', { headers: bearer({ roles: ['staff'] }) });
    expect(r.status).toBe(200);
    expect(r.body.settings.find(s => s.key === 'fe-firm_phone')).toMatchObject({ value: '555-0100', can_edit: false });
  });

  test('legacy no-roles staff JWT reads', async () => {
    const legacy = jwt.sign({ sub: 5, username: 'sb', user_auth: 'authorized', ver: 1 },
      SECRET, { expiresIn: '1h' });
    const r = await call('GET', '/api/app-settings', { headers: { authorization: 'Bearer ' + legacy } });
    expect(r.status).toBe(200);
  });

  test('portal token cannot read', async () => {
    const portal = jwt.sign({ sub: 7, aud: 'contact', ver: 1 }, SECRET, { expiresIn: '1h' });
    const r = await call('GET', '/api/app-settings', { headers: { authorization: 'Bearer ' + portal } });
    expect(r.status).toBe(401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// alert_auto_send_to_operator (tenancy E2): a superuser's to switch, nobody else's
// ─────────────────────────────────────────────────────────────────────────────
// The key sends the TEXT of a firm's alerts out of the firm. Reading System
// Alerts and sending one by hand are a superuser's own sign-in with step-up,
// so the switch is held to the same: `edit: 'su'` in the registry (Fred's
// ruling 2026-12-31: pressable, by a superuser). The route lets ONE writer
// through, on PUT and on restore: a superuser's own JWT carrying a live
// step-up. Every other writer gets one fixed sentence before any
// app_settings statement.
describe('alert_auto_send_to_operator is switched by a superuser only (posture su)', () => {
  const apiKeys = require('../lib/apiKeys');
  const su = require('../lib/auth.superuser');
  const reg = require('../lib/settingsRegistry');
  const KEY = 'alert_auto_send_to_operator';
  const URL = `/api/app-settings/${KEY}`;
  const SENTENCE = { status: 'error', message: 'Send error alerts to YisraCase support automatically is changed only by a superuser, signed in as themselves' };
  const STEP_UP = { error: 'Elevation required — confirm your password to use superuser tools.', code: 'elevation_required' };
  const SCOPED = 'yck_' + 'g'.repeat(22);     // secret-scan: allow (a made-up key of the test's own table)
  const ROUTE_ONLY = 'yck_' + 'h'.repeat(22); // secret-scan: allow
  const SU = { sub: 6, username: 'IT', user_type: 1, roles: ['it', 'admin', 'su'] };
  const elev = (userId = 6) => ({ 'x-su-elevation': su.mintElevationToken(userId) });
  const suHeaders = () => Object.assign(bearer(SU), elev());

  // One firm's app_settings row for the key (absent when `value` is undefined), its versions, the api_keys table
  // and the two audit tables. Any other statement throws.
  // `loose`: the row and its versions answer ANY asked key — a collation that calls the asked spelling equal to the stored one.
  function suDb({ value, versions = [], key = KEY, loose = false } = {}) {
    const st = { row: value === undefined ? null : { key: key, value, is_secret: 0, is_editable: 1, type: null, updated_at: '2026-12-31 10:00:00' },
      versions: versions.map((v) => ({ ...v })), admin: [] };
    const keys = {
      [apiKeys.hashKey(SCOPED)]: { id: 21, label: 'firm-bot', revoked_at: null, expires_at: null, scopes: ['firm.settings'] },
      [apiKeys.hashKey(ROUTE_ONLY)]: { id: 22, label: 'route-bot', revoked_at: null, expires_at: null, scopes: ['route:/api/app-settings'] },
    };
    const calls = [];
    const query = async (sql, params = []) => {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: norm, params });
      if (/^INSERT INTO jwt_api_audit_log/.test(norm)) return [{ affectedRows: 1 }];
      if (/^INSERT INTO admin_audit_log/.test(norm)) {
        st.admin.push({ tool: params[0], userId: params[1], username: params[2], route: params[3], method: params[4], status: params[5], details: params[10] == null ? null : JSON.parse(params[10]) });
        return [{ affectedRows: 1 }];
      }
      if (/FROM api_keys WHERE key_hash/.test(norm)) { const r = keys[params[0]]; return [r ? [{ ...r }] : []]; }
      if (/^UPDATE api_keys SET last_used_at/.test(norm)) return [{ affectedRows: 1 }];
      if (/^SELECT id, old_value FROM app_settings_versions WHERE id = \? AND setting_key = \?$/.test(norm)) {
        return [st.versions.filter((v) => v.id === params[0] && (loose || params[1] === key)).map((v) => ({ id: v.id, old_value: v.old_value }))];
      }
      if (/^INSERT INTO app_settings_versions \(setting_key, old_value, new_value, changed_by, changed_via\)/.test(norm)) {
        st.versions.push({ id: st.versions.length + 1, setting_key: params[0], old_value: params[1], new_value: params[2], changed_by: params[3], changed_via: params[4] });
        return [{ affectedRows: 1 }];
      }
      if (/^UPDATE app_settings SET `value` = \? WHERE `key` = \?$/.test(norm) && params[1] === key) { st.row.value = params[0]; return [{ affectedRows: 1 }]; }
      if (/^INSERT INTO app_settings \(`key`, `value`, is_secret, is_editable\) VALUES \(\?, \?, 0, 1\)$/.test(norm) && params[0] === key) {
        st.row = { key: key, value: params[1], is_secret: 0, is_editable: 1, type: null, updated_at: '2026-12-31 11:00:00' };
        return [{ affectedRows: 1 }];
      }
      if (/FROM app_settings WHERE `key` IN \(\?\)/.test(norm)) return [st.row && params[0].includes(key) ? [{ ...st.row, category: null, label: null, description: null, sort_order: null }] : []];   // GET
      if (/FROM app_settings WHERE `key` = \?/.test(norm)) return [st.row && (loose || params[0] === key) ? [{ ...st.row }] : []];   // another key: no row
      throw new Error('unscripted query: ' + norm);
    };
    const db = { calls, st, query,
      getConnection: async () => ({ query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, destroy: () => {} }) };
    db.withTransaction = (fn, opts) => withTransaction(db, fn, opts);
    return db;
  }
  // call() with this section's database: the same bounded request, the same real router.
  function hit(db, method, urlPath, { headers = {}, body, run = false, auth = null } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; if (run) req.codeRun = Object.freeze({ id: 41, userId: 6 }); next(); });
    app.use(require('../routes/api.appSettings'));
    return new Promise((resolve, reject) => {
      const server = app.listen(0, () => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const req = http.request({ port: server.address().port, path: urlPath, method,
          headers: Object.assign(payload ? { 'content-type': 'application/json' } : {}, headers) }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => { server.closeAllConnections(); server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), db }); });
        });
        req.setTimeout(4000, () => req.destroy(new Error(`no answer from ${method} ${urlPath} in 4 s`)));
        req.on('error', (e) => { server.closeAllConnections(); server.close(); reject(e); });
        if (payload) req.write(payload);
        req.end();
      });
    });
  }
  const put = (db, headers, value = '1', extra = {}) => hit(db, 'PUT', URL, { headers, body: { value }, ...extra });
  const restore = (db, headers, extra = {}) => hit(db, 'POST', `${URL}/restore`, { headers, body: { version_id: 1 }, ...extra });
  const OLD_ON = [{ id: 1, old_value: '1', new_value: '0' }];   // version 1 replaced '1': restoring it switches the key ON

  afterEach(() => { delete process.env.SU_STEPUP; });

  // Every writer that is NOT a superuser's own sign-in. Each carries a live step-up token for its own user id where
  // it has one, so the refusal is the caller's, never a missing step-up.
  const REFUSED = [
    ['a firm.settings holder (admin role)', () => Object.assign(bearer({ sub: 7, username: 'adm', roles: ['staff', 'admin'] }), elev(7))],
    ['the it role', () => Object.assign(bearer({ sub: 6, username: 'IT', roles: ['staff', 'it'] }), elev())],
    ['an AI user holding every role', () => Object.assign(bearer({ sub: 9, username: 'ai', user_type: 2, roles: ['staff', 'admin', 'it', 'su'] }), elev(9))],
    ['the internal credential (a NULL-scope x-api-key)', () => Object.assign({ 'x-api-key': process.env.INTERNAL_API_KEY }, elev())],
    ['an API key scoped to firm.settings', () => Object.assign({ 'x-api-key': SCOPED }, elev())],
    ['a superuser under live View-as', () => Object.assign(bearer({ ...SU, view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'IT' } }), elev())],
    ['a legacy "authorized - SU" token with no roles claim', () => Object.assign({ authorization: 'Bearer ' + jwt.sign({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized - SU', aud: 'staff', ver: 1 }, SECRET, { expiresIn: '1h' }) }, elev())],
  ];

  test('the registry: a firm setting on the firm page, posture su, off by default, closed to automation, with the question it asks', () => {
    const e = reg.get(KEY);
    expect([e.kind, e.home, e.section, e.type, reg.editOf(e), reg.defaultOf(KEY)]).toEqual(['firm', 'firm', 'routing', 'bool', 'su', '0']);
    expect(reg.automationMayWrite(KEY, 0).ok).toBe(false);
    expect(e.automation).not.toBe(true);
    expect(e.alsoWrite).toBeUndefined();
    expect(e.confirmOn).toBe('The text of this firm\'s error and critical system alerts will be emailed to the platform operator (YisraCase support) automatically after each alert sweep, until this is switched off. That text may quote names and details from this firm\'s records.');
    expect(e.desc).toContain('Only a superuser can switch this, here, signed in as themselves (YisraCase may ask for their password first)');
    expect(e.desc).not.toMatch(/console/i);
    // it is the only key of the posture today: a second one is a deliberate review of this file
    expect(Object.keys(reg.SETTINGS).filter((k) => reg.editOf(reg.SETTINGS[k]) === 'su')).toEqual([KEY]);
    expect([reg.suOnlyKey(KEY), reg.suOnlyKey('ALERT_auto_send_to_operator  '), reg.suOnlyKey('firm_name'), reg.suOnlyKey('nope'), reg.suOnlyKey(null)]).toEqual([true, true, false, false, false]);
  });

  test('the posture is refused at load on a key automation writes, on a kind no person edits, and in a home with no editor', () => {
    const ok = { kind: 'firm', home: 'firm', section: 'routing', type: 'bool', edit: 'su', label: 'x', desc: 'x' };
    expect(() => reg.assertSuPosture({ k: ok })).not.toThrow();
    expect(() => reg.assertSuPosture({ k: { ...ok, edit: 'ui', automation: true } })).not.toThrow();
    expect(() => reg.assertSuPosture({ k: { ...ok, automation: true } })).toThrow('settingsRegistry: k edit \'su\' is not allowed on an automation-writable key');
    for (const kind of ['state', 'secret', 'access', 'retired']) expect(() => reg.assertSuPosture({ k: { ...ok, kind } })).toThrow(`settingsRegistry: k edit 'su' is not allowed on kind ${kind}`);
    expect(() => reg.assertSuPosture({ k: { ...ok, home: 'console' } })).toThrow('settingsRegistry: k edit \'su\' is not allowed in home console');
  });

  test.each(REFUSED)('PUT by %s → 403 with the fixed sentence, no app_settings statement, and the refusal audited', async (_n, headers) => {
    const db = suDb({ value: '0' });
    const r = await put(db, headers());
    expect([r.status, r.body]).toEqual([403, SENTENCE]);
    expect(settingsQueries(db)).toEqual([]);
    await flush();
    expect(db.st.admin.map((a) => [a.tool, a.route, a.method, a.status])).toEqual([['app_settings', URL, 'PUT', 'rejected_not_su']]);
    expect(db.st.row.value).toBe('0');
  });

  test.each(REFUSED)('restore to ON by %s → the same 403, no app_settings statement', async (_n, headers) => {
    const db = suDb({ value: '0', versions: OLD_ON });
    const r = await restore(db, headers());
    expect([r.status, r.body]).toEqual([403, SENTENCE]);
    expect(settingsQueries(db)).toEqual([]);
    await flush();
    expect(db.st.admin.map((a) => [a.method, a.status])).toEqual([['POST', 'rejected_not_su']]);
  });

  test('a plain staff sign-in and a sign-in with no roles get the same sentence (never "needs the firm.settings permission")', async () => {
    for (const roles of [['staff'], []]) {
      const db = suDb({ value: '0' });
      const r = await put(db, bearer({ roles }));
      expect([r.status, r.body]).toEqual([403, SENTENCE]);
      expect(settingsQueries(db)).toEqual([]);
    }
  });

  test('an API key whose scopes do not name firm.settings is stopped at the mount, before the handler: 403, nothing read or written', async () => {
    for (const send of [put, restore]) {
      const db = suDb({ value: '0', versions: OLD_ON });
      const r = await send(db, { 'x-api-key': ROUTE_ONLY });
      expect(r.status).toBe(403);
      expect(settingsQueries(db)).toEqual([]);
      expect(db.st.row.value).toBe('0');
    }
  });

  test('a sealed code run is refused before anything else, a superuser\'s own elevated sign-in included (the alert_ prefix rule)', async () => {
    const runSettings = require('../lib/codeRunSettings');
    expect(runSettings.refused(KEY)).toBe(true);
    for (const send of [put, restore]) {
      const db = suDb({ value: '0', versions: OLD_ON });
      const r = await send(db, suHeaders(), ...(send === put ? ['1', { run: true }] : [{ run: true }]));
      expect([r.status, r.body]).toEqual([403, { status: 'error', message: runSettings.MESSAGE }]);
      expect(settingsQueries(db)).toEqual([]);
      expect(db.st.admin).toEqual([]);
    }
  });

  test('a superuser without a step-up → 401 elevation_required in the shape the shell answers with its password prompt; nothing read or written', async () => {
    const WRONG_USER = { 'x-su-elevation': su.mintElevationToken(7) };
    const STAFF_TOKEN = { 'x-su-elevation': tok(SU) };   // a session token is not a step-up
    for (const extra of [{}, WRONG_USER, STAFF_TOKEN, { 'x-su-elevation': 'not-a-token' }]) {
      for (const send of [put, restore]) {
        const db = suDb({ value: '0', versions: OLD_ON });
        const r = await send(db, Object.assign(bearer(SU), extra));
        expect([r.status, r.body]).toEqual([401, STEP_UP]);
        expect(settingsQueries(db)).toEqual([]);
        await flush();
        expect(db.st.admin.map((a) => [a.tool, a.userId, a.status])).toEqual([['app_settings', 6, 'rejected_no_elevation']]);
      }
    }
  });

  test('a superuser\'s own elevated sign-in switches it ON: row updated, ONE version row naming them, and the act audited', async () => {
    const db = suDb({ value: '0' });
    const r = await put(db, suHeaders(), '1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'success', setting: { key: KEY, value: '1', updated_at: '2026-12-31 10:00:00' } });
    expect(db.st.row.value).toBe('1');
    expect(db.st.versions).toEqual([{ id: 1, setting_key: KEY, old_value: '0', new_value: '1', changed_by: 6, changed_via: 'ui' }]);
    expect(db.st.admin).toEqual([{ tool: 'app_settings', userId: 6, username: 'IT', route: URL, method: 'PUT', status: 'ok',
      details: { key: KEY, old_value: '0', new_value: '1', via: 'ui' } }]);
  });

  test('…and OFF again; with no row yet the first switch inserts it (old value NULL)', async () => {
    const on = suDb({ value: '1' });
    expect((await put(on, suHeaders(), '0')).status).toBe(200);
    expect([on.st.row.value, on.st.versions.map((v) => [v.old_value, v.new_value, v.changed_by])]).toEqual(['0', [['1', '0', 6]]]);
    const fresh = suDb();
    expect((await put(fresh, suHeaders(), '1')).status).toBe(200);
    expect([fresh.st.row.value, fresh.st.versions.map((v) => [v.old_value, v.new_value])]).toEqual(['1', [[null, '1']]]);
    expect(fresh.st.admin.map((a) => a.details)).toEqual([{ key: KEY, old_value: null, new_value: '1', via: 'ui' }]);
  });

  test('an ordinary firm setting is not this posture: an admin changes it with no step-up, it is versioned, and no superuser audit row is written', async () => {
    const db = suDb({ value: 'Old Name', key: 'firm_name' });
    const r = await hit(db, 'PUT', '/api/app-settings/firm_name', { headers: bearer({ sub: 7, username: 'adm', roles: ['staff', 'admin'] }), body: { value: 'New Name' } });
    expect([r.status, db.st.row.value]).toEqual([200, 'New Name']);
    expect(db.st.versions).toHaveLength(1);
    await flush();
    expect(db.st.admin).toEqual([]);
  });

  test('the value is the STRING 1 or 0: a number, a boolean or a list that reads as one is refused by the registry itself', () => {
    for (const v of [1, 0, true, false, ['1'], ['0'], null, undefined]) expect(reg.validate(KEY, v)).toBe('must be exactly 1 or 0');
    expect([reg.validate(KEY, '1'), reg.validate(KEY, '0')]).toEqual([true, true]);
  });

  test('the registry checks its own su postures when it loads', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'settingsRegistry.js'), 'utf8');
    expect(src.match(/^assertSuPosture\(SETTINGS\);$/gm)).toHaveLength(1);
  });

  // The route never folds a key. A spelling MySQL's utf8mb4_general_ci would call equal to the real key (an accent,
  // which the registry's own folding does not cover) or one that only looks like it (a tab at the end) is not the
  // registered key: no posture, no row of its own, and the stored row's key is compared byte for byte.
  test.each([
    ['an accent variant', '/api/app-settings/%C3%A1lert_auto_send_to_operator'],
    ['a tab after the key', `/api/app-settings/${KEY}%09`],
  ])('%s is not the key: PUT and restore answer 404 — with no row, with the real key\'s row, and when the database calls the two equal — and nothing is written', async (_n, url) => {
    for (const make of [() => suDb(), () => suDb({ value: '0', versions: OLD_ON }), () => suDb({ value: '0', versions: OLD_ON, loose: true })]) {
      for (const [method, path, body] of [['PUT', url, { value: '1' }], ['POST', `${url}/restore`, { version_id: 1 }]]) {
        const db = make();
        const before = db.st.row ? db.st.row.value : null;
        const r = await hit(db, method, path, { headers: suHeaders(), body });
        expect([method, r.status]).toEqual([method, 404]);
        expect([writes(db), db.st.versions.length, db.st.row ? db.st.row.value : null]).toEqual([[], db.st.versions.length, before]);
        expect(db.calls.filter((c) => /^(UPDATE|INSERT INTO) app_settings/.test(c.sql))).toEqual([]);
        await flush();
        expect(db.st.admin).toEqual([]);
      }
    }
  });

  test('an unchanged value writes nothing: no version row, no audit row', async () => {
    const db = suDb({ value: '1' });
    const r = await put(db, suHeaders(), '1');
    expect(r.status).toBe(200);
    expect([writes(db), db.st.versions, db.st.admin]).toEqual([[], [], []]);
  });

  test('restore by a superuser\'s own elevated sign-in: the old value comes back, versioned as a restore and audited', async () => {
    const db = suDb({ value: '0', versions: OLD_ON });
    const r = await restore(db, suHeaders());
    expect([r.status, r.body.setting.value, db.st.row.value]).toEqual([200, '1', '1']);
    expect(db.st.versions[1]).toMatchObject({ old_value: '0', new_value: '1', changed_by: 6, changed_via: 'restore' });
    expect(db.st.admin.map((a) => [a.method, a.status, a.details])).toEqual([['POST', 'ok', { key: KEY, old_value: '0', new_value: '1', via: 'restore' }]]);
  });

  test.each([[''], [' '], [' 1'], ['1 '], ['01'], ['true'], ['on'], ['yes'], ['2'], ['-1'], ['1\n'], ['１']])('only "0" and "1" are stored: %j → 400, nothing written', async (value) => {
    const db = suDb({ value: '0' });
    const r = await put(db, suHeaders(), value);
    expect([r.status, r.body]).toEqual([400, { status: 'error', message: 'must be exactly 1 or 0' }]);
    expect([writes(db), db.st.versions, db.st.row.value]).toEqual([[], [], '0']);
  });

  test('a value that is not text is refused before the row is read; a restore that would store blank is refused too', async () => {
    for (const value of [1, true, ['1'], { v: '1' }, null]) {
      const db = suDb({ value: '0' });
      const r = await put(db, suHeaders(), value);
      expect(r.status).toBe(400);
      expect([settingsQueries(db), db.st.row.value]).toEqual([[], '0']);
    }
    const db = suDb({ value: '1', versions: [{ id: 1, old_value: null, new_value: '1' }] });
    const r = await restore(db, suHeaders());
    expect([r.status, r.body.message, db.st.row.value, writes(db)]).toEqual([400, 'must be exactly 1 or 0', '1', []]);
  });

  test('the strict rule is the posture\'s: an ordinary bool still takes blank and a padded 1', () => {
    expect([reg.validate('manage_allow_cancel', ''), reg.validate('manage_allow_cancel', ' 1 '), reg.validate('manage_allow_cancel', '2')]).toEqual([true, true, 'must be 1 or 0']);
    expect([reg.validate(KEY, '0'), reg.validate(KEY, '1'), reg.validate(KEY, ''), reg.validate(KEY, ' 1 ')]).toEqual([true, true, 'must be exactly 1 or 0', 'must be exactly 1 or 0']);
  });

  test('with the step-up switched off for the whole app (SU_STEPUP=0) a superuser writes without it; everyone else is still refused', async () => {
    process.env.SU_STEPUP = '0';
    const db = suDb({ value: '0' });
    expect((await put(db, bearer(SU), '1')).status).toBe(200);
    const adm = suDb({ value: '0' });
    expect([(await put(adm, bearer({ sub: 7, roles: ['staff', 'admin'] }))).status, adm.st.row.value]).toEqual([403, '0']);
  });

  const canEdit = async (headers) => {
    const r = await hit(suDb({ value: '0' }), 'GET', '/api/app-settings?home=firm', { headers });
    expect(r.status).toBe(200);
    return r.body.settings.find((s) => s.key === KEY);
  };
  test('the list: can_edit is true for a superuser\'s own sign-in and false for everyone else; the row carries the posture and the question', async () => {
    const row = await canEdit(bearer(SU));
    expect(row).toMatchObject({ edit: 'su', can_edit: true, also_write: null, value: '0', type: 'bool', confirm_on: reg.get(KEY).confirmOn });
    // the step-up is asked for on the write, never to see the switch
    const others = [
      bearer({ sub: 7, roles: ['staff', 'admin'] }), bearer({ sub: 6, roles: ['staff', 'it'] }), bearer({ roles: ['staff'] }),
      bearer({ sub: 9, user_type: 2, roles: ['staff', 'admin', 'it', 'su'] }),
      bearer({ ...SU, view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'IT' } }),
      { 'x-api-key': process.env.INTERNAL_API_KEY },
    ];
    for (const headers of others) expect(await canEdit(headers)).toMatchObject({ edit: 'su', can_edit: false, also_write: null });
    // an ordinary firm key is unchanged: admin edits it
    const admin = await hit(suDb({ value: '0' }), 'GET', '/api/app-settings?home=firm', { headers: bearer({ sub: 7, roles: ['staff', 'admin'] }) });
    expect(admin.body.settings.find((s) => s.key === 'firm_name')).toMatchObject({ edit: 'ui', can_edit: true, confirm_on: null });
  });

  test('a connected AI app\'s token is not the superuser\'s own sign-in, whatever roles it carries', () => {
    const { _suSelf } = require('../routes/api.appSettings');
    const me = { type: 'jwt', userId: 6, user_type: 1, roles: ['su'] };
    expect(_suSelf(me)).toBe(true);
    expect([_suSelf({ ...me, mcpGrant: { id: 3 } }), _suSelf({ ...me, viewAs: true }), _suSelf({ ...me, impersonator: { userId: 6, username: 'IT' } }),
      _suSelf({ ...me, type: 'api_key' }), _suSelf({ ...me, user_type: 2 }), _suSelf({ ...me, roles: ['admin', 'it'] }), _suSelf(null)]).toEqual([false, false, false, false, false, false, false]);
  });

  test.each(REFUSED.slice(0, 3).concat([['a superuser\'s own elevated sign-in', suHeaders]]))('creating it as a new variable by %s is refused: a registered key is never minted', async (_n, headers) => {
    const db = suDb();
    const r = await hit(db, 'POST', '/api/app-settings', { headers: headers(), body: { key: KEY, value: '1' } });
    expect([403, 409]).toContain(r.status);
    expect([writes(db), db.st.row]).toEqual([[], null]);
  });

  test('history is read under the home\'s capability, as for any key (it shows who switched it and when)', async () => {
    const db = suDb({ value: '1' });
    db.query = ((orig) => async (sql, params) => (/FROM app_settings_versions v LEFT JOIN users/.test(String(sql)) ? [[]] : orig(sql, params)))(db.query);
    expect((await hit(db, 'GET', `${URL}/history`, { headers: bearer({ sub: 7, roles: ['staff', 'admin'] }) })).status).toBe(200);
    expect((await hit(db, 'GET', `${URL}/history`, { headers: bearer({ roles: ['staff'] }) })).status).toBe(403);
  });

  test('the SU db console still reaches the row: a superuser\'s own JWT plus the step-up (it writes no version row)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'admin.dbConsole.js'), 'utf8');
    expect(src).toContain('router.post("/admin/db/query", ...superuserOnly,');
    expect(src).toContain('router.post("/admin/db/batch", ...superuserOnly,');
    const guard = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'auth.superuser.js'), 'utf8');
    expect(guard).toContain('return [jwtOrApiKey, makeSuperuserCheck(tool), makeElevationCheck(tool), makeRateLimitMiddleware(tool)];');
  });
});
