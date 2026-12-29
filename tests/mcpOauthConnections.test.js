// tests/mcpOauthConnections.test.js
//
/**
 * The connections page's routes (routes/api.mcpOauthConnections.js).
 *
 * The REAL router behind the REAL staff gate (a JWT signed here with a
 * throwaway secret). services/mcpOauthTokens (listGrants, revokeOne) and
 * services/mcpOauthService (readSettingsView, writeSetting) are spied — what
 * they do on a real engine is tests/mcpOauthP1a4.mysql.test.js; what is held
 * HERE is who may reach them and with what:
 *   - they answer whatever the setting says (off included); another host → 404;
 *   - no machine key, no View-as, no disabled user; "superuser" is the users
 *     ROW, not the token;
 *   - the list is one's own unless a superuser asks for everyone's; the
 *     settings ride only in a superuser's answer;
 *   - ending: one's own with no step-up; someone else's only for a superuser
 *     WITH the step-up; a stranger's id, a missing id and a malformed id are
 *     the same 404; the id handed down is a whole number, `any` only for
 *     another person's;
 *   - settings: superuser + step-up; one named setting; the switch is text,
 *     a list is an array of strings (stored as JSON) or null (stored blank);
 *     a refusal by the service is a 400 with its words; changes are audited
 *     with before and after;
 *   - the one 401 is the step-up's.
 *
 * Every address, name and id here is made up (example.test).
 */
'use strict';

process.env.JWT_SECRET = 'mcp-oauth-connections-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const VIEW = { mode: 'su', redirectUris: { inForce: ['https://ai.example.test/callback'], defaults: false, unreadable: false }, clientHosts: { inForce: ['ai.example.test'], defaults: true, unreadable: false } };
const ROW = { id: 41, userId: 7, username: 'staff.person', clientName: 'Example AI', clientId: 'https://ai.example.test/oauth/client.json', redirectUri: 'https://ai.example.test/callback', host: APP, createdAt: '2026-12-20T10:00:00.000Z', lastUsedAt: null, endedAt: null, endedReason: null, live: true, levels: [{ level: 'read', expiresAt: null }] };

describe('the connections routes', () => {
  let server; let base; let db; let tokens; let svc;

  function makeDb() {
    const d = {
      audits: [], statements: [], grants: { 41: 7, 42: 6, 43: 8 },
      users: {
        6: { user: 6, username: 'root.person', user_auth: 'authorized', roles: 'it,admin,su' },
        7: { user: 7, username: 'staff.person', user_auth: 'authorized', roles: 'staff' },
        8: { user: 8, username: 'gone.person', user_auth: 'disabled', roles: 'staff' },
      },
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push([f, params]);
        for (const p of params) if (!(p === null || typeof p === 'string' || typeof p === 'number')) throw new Error('a non-text parameter reached SQL: ' + JSON.stringify(p));
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], status: params[5], details: JSON.parse(params[10]) }); return [{}, []]; }
        if (f === 'SELECT user, username, user_auth, roles, user_type FROM users WHERE user = ?') return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
        if (f === 'SELECT * FROM mcp_grants WHERE id = ?') return [d.grants[params[0]] ? [typeof d.grants[params[0]] === 'object' ? { ...d.grants[params[0]] } : { user_id: d.grants[params[0]] }] : [], []];
        if (/^INSERT INTO jwt_api_audit_log/.test(f)) return [{}, []];
        throw new Error('unexpected SQL: ' + f.slice(0, 100));
      },
    };
    return d;
  }

  const login = (sub = 7, extra = {}) => jwt.sign(
    { sub, username: db.users[sub] ? db.users[sub].username : 'nobody', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra },
    process.env.JWT_SECRET, { expiresIn: '1h' });

  beforeEach(async () => {
    jest.resetModules();
    db = makeDb();
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: 'www.example.test', is_primary: 1 }, { id: 3, hostname: APP, role: 'app' }] });
    tokens = require('../services/mcpOauthTokens');
    jest.spyOn(tokens, 'listGrants').mockResolvedValue([{ ...ROW }]);
    jest.spyOn(tokens, 'revokeOne').mockImplementation(async (_db, id) => ({ ok: true, grantId: id, userId: typeof db.grants[id] === 'object' ? db.grants[id].user_id : db.grants[id], already: false }));
    svc = require('../services/mcpOauthService');
    jest.spyOn(svc, 'readSettingsView').mockResolvedValue(JSON.parse(JSON.stringify(VIEW)));
    jest.spyOn(svc, 'writeSetting').mockResolvedValue({ ok: true, changed: true, was: 'su' });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/api.mcpOauthConnections'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

  async function call(method, p, body, { host = APP, token = login(), headers = {} } = {}) {
    const r = await fetch(base + p, {
      method, redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'x-original-host': host, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: r.status, headers: r.headers, json, text };
  }
  const elev = (sub = 6) => ({ 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(sub) });
  const root = { get token() { return login(6); } };
  const rootUp = () => ({ token: login(6), headers: elev(6) });
  const list = (o, q = '') => call('GET', '/api/mcp-oauth/connections' + q, undefined, o);
  const end = (id, o) => call('POST', `/api/mcp-oauth/connections/${id}/revoke`, {}, o);
  const set = (body, o) => call('PUT', '/api/mcp-oauth/settings', body, o);
  const touched = () => [tokens.listGrants.mock.calls.length, tokens.revokeOne.mock.calls.length, svc.writeSetting.mock.calls.length];
  const EVERY = [() => list(), () => end(41), () => set({ setting: 'mode', value: '0' }, rootUp())];

  // ── who may reach them ────────────────────────────────────────────────────
  test('every route: no login, a machine key, View-as, a disabled or unknown person, another host — refused, nothing called', async () => {
    for (const [how, status] of [
      [{ token: null }, 401],
      [{ token: null, headers: { 'x-api-key': 'k'.repeat(40) } }, 401],
      [{ token: login(7, { view_as: true, view_as_mode: 'live', impersonator: 6 }) }, 403],
      [{ token: login(8) }, 403],
      [{ token: login(9) }, 403],
      [{ host: 'www.example.test' }, 404],
    ]) {
      for (const [m, p, b] of [['GET', '/api/mcp-oauth/connections'], ['POST', '/api/mcp-oauth/connections/41/revoke', {}], ['PUT', '/api/mcp-oauth/settings', { setting: 'mode', value: '0' }]]) {
        const r = await call(m, p, b, how);
        expect([m, JSON.stringify(Object.keys(how)), r.status]).toEqual([m, JSON.stringify(Object.keys(how)), status]);
      }
    }
    expect(touched()).toEqual([0, 0, 0]);
  });

  test('they never read the switch: the page works while the connector is off', async () => {
    for (const f of EVERY) expect((await f()).status).toBe(200);
    expect(db.statements.filter(([f]) => /app_settings/.test(f))).toEqual([]);
    expect((await list()).headers.get('cache-control')).toBe('no-store');
  });

  test('a busy person is slowed, per person', async () => {
    let last;
    for (let i = 0; i < 61; i++) last = await list();
    expect([last.status, last.json.code]).toEqual([429, 'slow_down']);
    expect((await list(root)).status).toBe(200);
  });

  // ── the list ──────────────────────────────────────────────────────────────
  test('one\'s own list; the settings are not in a staff answer, even asked for', async () => {
    const r = await list();
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ status: 'ok', me: { userId: 7, superuser: false, mayHoldDev: false }, everyone: false, connections: [ROW], capped: false, endedDays: 30, idleDays: 30, devDays: 30, writeEnabled: false });
    expect(tokens.listGrants.mock.calls).toEqual([[db, 7]]);
    const all = await list(undefined, '?all=1');
    expect([all.status, all.json.code]).toEqual([403, 'superuser_only']);
    expect(tokens.listGrants.mock.calls).toHaveLength(1);
    expect(svc.readSettingsView).not.toHaveBeenCalled();
  });

  test('a superuser: their own by default, everyone\'s only on all=1 exactly, and the settings ride along — no step-up to look', async () => {
    const mine = await list(root);
    expect(mine.json.me).toEqual({ userId: 6, superuser: true, mayHoldDev: true });
    expect(mine.json.settings).toEqual({ ...VIEW, modes: ['0', 'su'], defaultRedirectUris: expect.any(Array), defaultClientHosts: ['claude.ai'], maxEntries: 50 });
    for (const q of ['?all=true', '?all=1&all=1', '?all[]=1', '?all=01']) expect((await list(root, q)).json.everyone).toBe(false);
    expect((await list(root, '?all=1')).json.everyone).toBe(true);
    expect(tokens.listGrants.mock.calls.map((c) => c[1])).toEqual([6, 6, 6, 6, 6, null]);
  });

  test('who may hold the developer level is the server\'s word on the row read now — a token\'s claim does not make it, and neither does the level being off the list', async () => {
    const levels = require('../lib/mcpLevels');
    expect((await list({ token: login(7, { roles: ['su'], user_auth: 'authorized - SU' }) })).json.me.mayHoldDev).toBe(false);
    expect((await list(root)).json.me.mayHoldDev).toBe(true);
    const holds = jest.spyOn(levels, 'mayHoldDev');
    await list(root);
    expect(holds.mock.calls.map((c) => [c[0].user, c[0].roles])).toEqual([[6, db.users[6].roles]]);   // asked of the row, each time
    jest.spyOn(levels, 'isShipped').mockImplementation((l) => l === 'read');
    expect((await list(root)).json.me.mayHoldDev).toBe(false);
  });

  test('"superuser" is the users row, not the token\'s claim — both ways', async () => {
    expect((await list({ token: login(7, { roles: ['su'], user_auth: 'authorized - SU' }) }, '?all=1')).status).toBe(403);
    db.users[6].roles = 'it,admin';
    expect((await list({ token: login(6, { roles: ['su'] }) })).json.me).toEqual({ userId: 6, superuser: false, mayHoldDev: false });
    expect((await set({ setting: 'mode', value: '0' }, rootUp())).status).toBe(403);
    expect(svc.writeSetting).not.toHaveBeenCalled();
  });

  test('capped: said when the list is full, and when the service says its statement was cut before one\'s own list was filtered', async () => {
    expect((await list()).json.capped).toBe(false);
    tokens.listGrants.mockResolvedValue(Object.defineProperty([{ ...ROW }], 'capped', { value: true }));
    expect((await list()).json.capped).toBe(true);
    tokens.listGrants.mockResolvedValue(Object.defineProperty([{ ...ROW }], 'capped', { value: false }));
    expect((await list()).json.capped).toBe(false);
    tokens.listGrants.mockResolvedValue(Array.from({ length: tokens.LIST_MAX }, (_, i) => ({ ...ROW, id: i + 1 })));
    expect((await list()).json.capped).toBe(true);
  });

  // ── ending one ────────────────────────────────────────────────────────────
  test('one\'s own: no step-up, the id a whole number, audited', async () => {
    const r = await end(41);
    expect([r.status, r.json]).toEqual([200, { status: 'ok', id: 41, already: false }]);
    expect(tokens.revokeOne.mock.calls).toEqual([[db, 41, { userId: 7, any: false }]]);
    expect(db.audits).toEqual([{ tool: 'mcpOauth', userId: 7, status: 'grant_revoked', details: { grant: 41, user: 7, reason: 'user' } }]);
  });

  test('already ended: fine, and not audited twice', async () => {
    tokens.revokeOne.mockResolvedValue({ ok: true, grantId: 41, userId: 7, already: true });
    expect((await end(41)).json).toEqual({ status: 'ok', id: 41, already: true });
    expect(db.audits).toEqual([]);
  });

  test('someone else\'s, a missing one and a malformed id are one and the same 404 to staff', async () => {
    const seen = [];
    for (const id of ['42', '999', '0', '-1', '41x', '1e2', '4294967296000', '041']) {
      const r = await end(id);
      seen.push([r.status, r.json && r.json.code, r.json && r.json.message]);
    }
    expect(new Set(seen.map((s) => JSON.stringify(s)))).toEqual(new Set([JSON.stringify([404, 'not_found', 'No such connection.'])]));
    expect(tokens.revokeOne).not.toHaveBeenCalled();
    expect(db.audits).toEqual([]);
  });

  test('a superuser ends someone else\'s only with the step-up; their own without', async () => {
    const no = await end(41, root);
    expect([no.status, no.json]).toEqual([401, { error: 'Confirm your password to continue.', code: 'elevation_required' }]);
    expect(tokens.revokeOne).not.toHaveBeenCalled();
    expect(db.audits.map((a) => [a.status, a.details])).toEqual([['connections_refused', { reason: 'no_elevation', what: 'revoke' }]]);
    // someone else's step-up token is not theirs
    expect((await end(41, { token: login(6), headers: elev(7) })).status).toBe(401);

    const yes = await end(41, rootUp());
    expect(yes.status).toBe(200);
    expect(tokens.revokeOne.mock.calls).toEqual([[db, 41, { userId: 6, any: true }]]);
    expect(db.audits[db.audits.length - 1]).toEqual({ tool: 'mcpOauth', userId: 6, status: 'grant_revoked', details: { grant: 41, user: 7, reason: 'admin' } });

    expect((await end(42, root)).status).toBe(200);
    expect(tokens.revokeOne.mock.calls[1]).toEqual([db, 42, { userId: 6, any: false }]);
    expect((await end(999, rootUp())).status).toBe(404);
  });

  // AI user B1: a connection that acts as an AI user is its approver's to end.
  test('a connection that acts as an AI user: its approver ends it as their own (no step-up); nobody else does without being a stepped-up superuser', async () => {
    db.grants[44] = { user_id: 9, approved_by: 7 };
    db.grants[45] = { user_id: 9, approved_by: 6 };
    db.grants[46] = { user_id: 9 }; // a row read on a schema without the column
    // the approver, who is not a superuser any more: still theirs to end
    const mine = await end(44);
    expect([mine.status, mine.json]).toEqual([200, { status: 'ok', id: 44, already: false }]);
    expect(tokens.revokeOne.mock.calls).toEqual([[db, 44, { userId: 7, any: false }]]);
    expect(db.audits).toEqual([{ tool: 'mcpOauth', userId: 7, status: 'grant_revoked', details: { grant: 44, user: 9, reason: 'user' } }]);
    // one somebody else approved, and one with no approver: the same 404 as any stranger's
    for (const id of [45, 46]) {
      const r = await end(id);
      expect([r.status, r.json.code, r.json.message]).toEqual([404, 'not_found', 'No such connection.']);
    }
    expect(tokens.revokeOne.mock.calls.length).toBe(1);
    // a superuser who approved it: no step-up; one who did not: the step-up
    expect((await end(45, root)).status).toBe(200);
    expect(tokens.revokeOne.mock.calls[1]).toEqual([db, 45, { userId: 6, any: false }]);
    expect((await end(44, root)).status).toBe(401);
    expect((await end(46, root)).status).toBe(401);
    expect(tokens.revokeOne.mock.calls.length).toBe(2);
    expect((await end(44, rootUp())).status).toBe(200);
    expect(tokens.revokeOne.mock.calls[2]).toEqual([db, 44, { userId: 6, any: true }]);
    expect(db.audits[db.audits.length - 1].details).toEqual({ grant: 44, user: 9, reason: 'admin' });
  });

  test('the service has the last word: it says not_found (the grant changed hands under the lock) → 404', async () => {
    tokens.revokeOne.mockResolvedValue({ ok: false, reason: 'not_found' });
    expect((await end(41)).status).toBe(404);
    expect(db.audits).toEqual([]);
  });

  // ── the settings ──────────────────────────────────────────────────────────
  test('staff never; a superuser only with the step-up', async () => {
    expect((await set({ setting: 'mode', value: '0' })).status).toBe(403);
    const no = await set({ setting: 'mode', value: '0' }, root);
    expect([no.status, no.json.code]).toEqual([401, 'elevation_required']);
    expect(svc.writeSetting).not.toHaveBeenCalled();
    expect(db.audits.map((a) => a.details)).toEqual([{ reason: 'no_elevation', what: 'settings' }]);
  });

  test('the switch is text; a list is an array of strings stored as JSON, or null stored blank', async () => {
    expect((await set({ setting: 'mode', value: 'su' }, rootUp())).json).toEqual({ status: 'ok', changed: true, settings: VIEW });
    expect((await set({ setting: 'redirectUris', value: ['https://ai.example.test/callback', 'http://localhost/callback'] }, rootUp())).status).toBe(200);
    expect((await set({ setting: 'clientHosts', value: null }, rootUp())).status).toBe(200);
    expect((await set({ setting: 'clientHosts', value: [] }, rootUp())).status).toBe(200);
    expect(svc.writeSetting.mock.calls.map((c) => c.slice(1))).toEqual([
      ['mcp_oauth_enabled', 'su', 6],
      ['mcp_oauth_redirect_uris', '["https://ai.example.test/callback","http://localhost/callback"]', 6],
      ['mcp_oauth_client_hosts', '', 6],
      ['mcp_oauth_client_hosts', '[]', 6],
    ]);
    expect(db.audits.map((a) => [a.status, a.details])[0]).toEqual(['setting_changed', { setting: 'mcp_oauth_enabled', from: 'su', to: 'su' }]);
    expect(db.audits).toHaveLength(4);
  });

  test('a body of another shape is a 400 before the step-up is asked or anything is written', async () => {
    const bad = [
      {}, [], { setting: 'mcp_oauth_enabled', value: '0' }, { setting: ['mode'], value: '0' }, { setting: 'constructor', value: '0' }, { setting: '__proto__', value: '0' },
      { setting: 'constructor', value: null }, { setting: 'toString', value: [] }, { setting: '__proto__', value: null }, { setting: 'hasOwnProperty', value: ['a.example.test'] },
      { setting: 'mode' }, { setting: 'mode', value: 0 }, { setting: 'mode', value: ['su'] }, { setting: 'mode', value: null },
      { setting: 'redirectUris', value: 'https://ai.example.test/callback' }, { setting: 'redirectUris', value: [1] }, { setting: 'redirectUris', value: [['x']] },
      { setting: 'redirectUris', value: { 0: 'x', length: 1 } }, { setting: 'clientHosts', value: Array.from({ length: 51 }, (_, i) => `h${i}.example.test`) },
      { setting: 'clientHosts', value: ['x'.repeat(601)] }, { setting: 'clientHosts' },
    ];
    for (const b of bad) {
      const r = await set(b, root);                      // no step-up token: a 401 here would mean the shape was not judged first
      expect([JSON.stringify(b).slice(0, 60), r.status]).toEqual([JSON.stringify(b).slice(0, 60), 400]);
    }
    expect(svc.writeSetting).not.toHaveBeenCalled();
  });

  test('the service refuses the value → 400 with its words, audited as refused; nothing changed → no audit row', async () => {
    svc.writeSetting.mockResolvedValue({ ok: false, message: 'This setting is stored under another spelling.' });
    const r = await set({ setting: 'redirectUris', value: ['https://ai.example.test/callback'] }, rootUp());
    expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'bad_value', message: 'This setting is stored under another spelling.' }]);
    expect(db.audits).toEqual([{ tool: 'mcpOauth', userId: 6, status: 'setting_refused', details: { setting: 'mcp_oauth_redirect_uris', reason: 'This setting is stored under another spelling.' } }]);
    svc.writeSetting.mockResolvedValue({ ok: true, changed: false });
    expect((await set({ setting: 'mode', value: 'su' }, rootUp())).json.changed).toBe(false);
    expect(db.audits).toHaveLength(1);
  });

  test('a value that cannot be stored is refused BEFORE the password is asked for, by the real validator, and audited', async () => {
    for (const b of [{ setting: 'redirectUris', value: ['ftp://x.example.test/cb'] }, { setting: 'clientHosts', value: ['Not A Host'] }, { setting: 'mode', value: '1' }, { setting: 'mode', value: 'SU' }]) {
      const r = await set(b, root);                      // no step-up token
      expect([JSON.stringify(b), r.status, r.json.code]).toEqual([JSON.stringify(b), 400, 'bad_value']);
      expect(typeof r.json.message).toBe('string');
    }
    expect(svc.writeSetting).not.toHaveBeenCalled();
    expect(db.audits.map((a) => [a.status, a.details.setting])).toEqual([
      ['setting_refused', 'mcp_oauth_redirect_uris'], ['setting_refused', 'mcp_oauth_client_hosts'], ['setting_refused', 'mcp_oauth_enabled'], ['setting_refused', 'mcp_oauth_enabled'],
    ]);
  });

  test('the list says when it has been cut at the service\'s limit', async () => {
    expect((await list()).json.capped).toBe(false);
    tokens.listGrants.mockResolvedValue(Array.from({ length: tokens.LIST_MAX }, (_, i) => ({ ...ROW, id: i + 1 })));
    expect((await list()).json.capped).toBe(true);
  });

  test('the only 401 these routes send is the step-up\'s', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'api.mcpOauthConnections.js'), 'utf8');
    expect(src.match(/status\(401\)/g)).toHaveLength(1);
    expect(src).toMatch(/res\.status\(401\)\.json\(\{ error: 'Confirm your password to continue\.', code: 'elevation_required' \}\)/);
    expect(src).not.toMatch(/allowApiKey\s*:/);
  });
});
