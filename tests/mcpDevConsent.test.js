// tests/mcpDevConsent.test.js
//
/**
 * MCP OAuth P1c-3a — the routes that tick and remove the developer level:
 *   POST /api/mcp-oauth/consent-dev { grant }                    (routes/api.mcpOauthConsent.js)
 *   POST /api/mcp-oauth/connections/:id/levels/:level/remove     (routes/api.mcpOauthConnections.js)
 *
 * The REAL routers behind the REAL staff gate (a JWT signed here with a
 * throwaway secret). services/mcpOauthTokens is spied — what tickDev and
 * removeLevel do is tests/mcpDevLevel.mysql.test.js's; what is held HERE is
 * who may reach them, in what order they are refused, and with what.
 *
 * THE LEVEL IS NOT OFFERED: the first block runs with lib/mcpLevels.js as it
 * is and shows both routes inert. The rest holds the level shipped by
 * replacing lib/mcpLevels.isShipped in jest's module registry.
 *
 *   - inert while unshipped: consent-dev answers what /consent answers for a
 *     level that has not shipped, before the body is read, and nothing is
 *     called, audited or mailed; the remove route is 404;
 *   - /consent never grants `dev`, even with the list holding it;
 *   - consent-dev: the setting; a real staff login — no session key, no
 *     machine key, no View-as, no connection's own token; the fresh row; who
 *     may hold the level; `grant` a whole number (text, a list, a float, an
 *     object are refused before anything is asked of the database); one's
 *     OWN connection, live, on this host; the reset-address rule; the
 *     password step-up from the CURRENT password, asked last; the service's
 *     own refusals; the audit row and the mail;
 *   - remove: one's own, no password, `dev` only.
 *
 * Every address, name and id here is made up (example.test).
 */
'use strict';

process.env.JWT_SECRET = 'mcp-dev-consent-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const MINE = { id: 41, host: APP, redirectUri: CB, clientId: CLIENT, clientName: 'Example AI', ended: false };
const EXPIRES = '2031-03-05T00:00:00.000Z';
const NOT_SHIPPED = { status: 'error', code: 'bad_request', message: 'levels must be one or more of: read' };

describe('the developer level\'s routes', () => {
  let server; let base; let db; let tokens; let notice; let levelsMod;

  function makeDb() {
    const d = {
      settings: { mcp_oauth_enabled: 'su' }, audits: [], statements: [], mailboxes: ['shared@mail.example.test'],
      users: {
        6: { user: 6, username: 'root.person', user_auth: 'authorized', roles: 'it,admin,su', email: 'root.person@outside.example.test' },
        7: { user: 7, username: 'staff.person', user_auth: 'authorized', roles: 'staff', email: 'staff.person@outside.example.test' },
        8: { user: 8, username: 'gone.person', user_auth: 'disabled', roles: 'staff,su', email: 'gone.person@outside.example.test' },
        9: { user: 9, username: 'inside.root', user_auth: 'authorized', roles: 'su', email: 'inside.root@mail.example.test' },
      },
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push(f);
        if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []];
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], route: params[3], status: params[5], details: JSON.parse(params[10]) }); return [{}, []]; }
        if (f === 'SELECT user, username, user_auth, roles, email, recovery_email, password_version FROM users WHERE user = ?') return [d.users[params[0]] ? [{ password_version: 0, recovery_email: null, ...d.users[params[0]] }] : [], []];
        if (f === 'SELECT user, username, user_auth, roles FROM users WHERE user = ?') return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE address = ? LIMIT 1') return [d.mailboxes.includes(params[0]) ? [{ 1: 1 }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1') return [d.mailboxes.some((m) => m.endsWith('@' + params[0])) ? [{ 1: 1 }] : [], []];
        if (/^INSERT INTO jwt_api_audit_log/.test(f)) return [{}, []];
        throw new Error('unexpected SQL: ' + f.slice(0, 100));
      },
    };
    return d;
  }

  const login = (sub = 6, extra = {}) => jwt.sign(
    { sub, username: db.users[sub] ? db.users[sub].username : 'nobody', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra },
    process.env.JWT_SECRET, { expiresIn: '1h' });

  beforeEach(async () => {
    jest.resetModules();
    delete process.env.SU_STEPUP;
    db = makeDb();
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 3, hostname: APP, role: 'app' }, { id: 4, hostname: 'app2.example.test', role: 'app' }] });
    levelsMod = require('../lib/mcpLevels');
    tokens = require('../services/mcpOauthTokens');
    jest.spyOn(tokens, 'ownGrant').mockImplementation(async (_db, id, userId) => (id === 41 && userId === 6 ? { ...MINE } : id === 43 && userId === 9 ? { ...MINE, id: 43 } : null));
    jest.spyOn(tokens, 'tickDev').mockResolvedValue({ ok: true, grantId: 41, expiresAt: EXPIRES, renewed: false });
    jest.spyOn(tokens, 'removeLevel').mockResolvedValue({ ok: true, grantId: 41, already: false });
    jest.spyOn(tokens, 'approveRequest').mockResolvedValue({ ok: true, grantId: 31, redirectUrl: `${CB}?code=x` });
    jest.spyOn(tokens, 'readRequest').mockResolvedValue({ host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope: 'read', secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
    notice = require('../services/mcpOauthNotice');
    jest.spyOn(notice, 'notifyNewGrant').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/api.mcpOauthConsent'));
    app.use(require('../routes/api.mcpOauthConnections'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { jest.restoreAllMocks(); delete process.env.SU_STEPUP; await new Promise((r) => server.close(r)); });

  const ship = () => jest.spyOn(levelsMod, 'isShipped').mockImplementation((l) => l === 'read' || l === 'dev');

  async function call(method, p, body, { host = APP, token = login(), headers = {}, raw } = {}) {
    const r = await fetch(base + p, {
      method, redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'x-original-host': host, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: r.status, headers: r.headers, json, text };
  }
  const elev = (sub = 6, pwv) => ({ 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(sub, undefined, pwv) });
  const asRoot = (o = {}) => ({ token: login(6), headers: elev(6), ...o });
  const tick = (body = { grant: 41 }, o = asRoot()) => call('POST', '/api/mcp-oauth/consent-dev', body, o);
  const untick = (id = 41, level = 'dev', o = { token: login(6) }) => call('POST', `/api/mcp-oauth/connections/${id}/levels/${level}/remove`, {}, o);
  const touched = () => [tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length, tokens.removeLevel.mock.calls.length, notice.notifyNewGrant.mock.calls.length, db.audits.length];

  // ─────────────────────────────────────────────────────────────────────────
  describe('as the code stands: the level is not offered', () => {
    test('consent-dev is inert: /consent\'s own answer for a level that has not shipped — for a stepped-up superuser, with any body — and nothing is called, audited or mailed', async () => {
      expect(levelsMod.isShipped('dev')).toBe(false);
      // what /consent says of a level that has not shipped
      const plain = await call('POST', '/api/mcp-oauth/consent', { request: 'Rq'.repeat(11), approve: true, levels: ['dev'] }, asRoot());
      expect([plain.status, plain.json]).toEqual([400, NOT_SHIPPED]);
      for (const body of [{ grant: 41 }, { grant: 'x' }, {}, [41], { grant: 41, levels: ['dev'] }]) {
        const r = await tick(body);
        expect([r.status, r.json]).toEqual([400, NOT_SHIPPED]);
      }
      // no password is asked for on the way to that answer
      const noStepup = await tick({ grant: 41 }, { token: login(6) });
      expect([noStepup.status, noStepup.json]).toEqual([400, NOT_SHIPPED]);
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });

    test('the caller\'s rules still come first while it is inert: the setting, the login, View-as, the mode', async () => {
      db.settings.mcp_oauth_enabled = '0';
      expect((await tick()).status).toBe(404);
      db.settings.mcp_oauth_enabled = 'su';
      expect((await tick({ grant: 41 }, { token: null })).status).toBe(401);
      expect((await tick({ grant: 41 }, { token: login(7) })).json.code).toBe('not_open_yet');
      expect((await tick({ grant: 41 }, { token: login(6, { view_as: true, view_as_mode: 'live', act: { sub: 7, username: 'staff.person' } }) })).json.code).toBe('not_as_someone_else');
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
    });

    test('the remove route is 404 while the level is not offered, and for any other level always', async () => {
      for (const level of ['dev', 'read', 'write', 'send', 'root', '__proto__']) {
        const r = await untick(41, level);
        expect([level, r.status, r.json.code]).toEqual([level, 404, 'not_found']);
      }
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
    });

    test('the shipped list is what the metadata and the consent pane offer: read, and no developer level', async () => {
      expect(require('../routes/mcpOauth').LEVELS_SHIPPED).toBe(levelsMod.LEVELS_SHIPPED);
      expect(require('../routes/api.mcpOauthConsent')._test.CONSENT_LEVELS).toEqual(['read']);
      const r = await call('GET', `/api/mcp-oauth/request/${'Rq'.repeat(11)}`, undefined, { token: login(6) });
      expect(r.json.levels.map((l) => l.id)).toEqual(['read']);
    });
  });

  test('/consent never grants `dev`, even when the shipped list holds it: the developer level has its own route', async () => {
    jest.resetModules();
    jest.doMock('../lib/mcpLevels', () => ({ ...jest.requireActual('../lib/mcpLevels'), LEVELS_SHIPPED: Object.freeze(['read', 'dev']), isShipped: (l) => l === 'read' || l === 'dev' }));
    try {
      require('../lib/publicHosts')._test({ db: null, resetCache: true });
      require('../lib/publicHosts')._test({ rows: [{ id: 3, hostname: APP, role: 'app' }] });
      const t = require('../services/mcpOauthTokens');
      const approve = jest.spyOn(t, 'approveRequest').mockResolvedValue({ ok: true, grantId: 31, redirectUrl: `${CB}?code=x` });
      jest.spyOn(t, 'readRequest').mockResolvedValue({ host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope: 'read', secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
      jest.spyOn(require('../services/mcpOauthNotice'), 'notifyNewGrant').mockImplementation(() => {});
      const consent = require('../routes/api.mcpOauthConsent');
      expect(require('../routes/mcpOauth').LEVELS_SHIPPED).toEqual(['read', 'dev']);
      expect(consent._test.CONSENT_LEVELS).toEqual(['read']);
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.db = db; next(); });
      app.use(consent);
      const s2 = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
      try {
        const post = async (levels) => {
          const r = await fetch(`http://127.0.0.1:${s2.address().port}/api/mcp-oauth/consent`, {
            method: 'POST', signal: AbortSignal.timeout(8000),
            headers: { 'x-original-host': APP, 'content-type': 'application/json', authorization: 'Bearer ' + login(6), 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(6, undefined, 0) },
            body: JSON.stringify({ request: 'Rq'.repeat(11), approve: true, levels }),
          });
          return { status: r.status, json: await r.json() };
        };
        for (const levels of [['dev'], ['read', 'dev']]) expect([levels, await post(levels)]).toEqual([levels, { status: 400, json: NOT_SHIPPED }]);
        expect(approve).not.toHaveBeenCalled();
        expect((await post(['read'])).status).toBe(200);
        expect(approve.mock.calls[0][1].levels).toEqual(['read']);
      } finally { await new Promise((r) => s2.close(r)); }
    } finally { jest.dontMock('../lib/mcpLevels'); }
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('held shipped: consent-dev', () => {
    beforeEach(() => { ship(); });

    test('a superuser, stepped up, on their own live connection: ticked, audited, mailed as a widening', async () => {
      const r = await tick();
      expect([r.status, r.json]).toEqual([200, { status: 'ok', grant: 41, level: 'dev', expiresAt: EXPIRES, renewed: false }]);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(tokens.ownGrant).toHaveBeenCalledWith(db, 41, 6);
      expect(tokens.tickDev).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, host: APP, passwordVersion: 0 });
      expect(db.audits).toEqual([{ tool: 'mcpOauth', userId: 6, route: '/api/mcp-oauth/consent-dev', status: 'dev_ticked', details: { grant_id: 41, expires_at: EXPIRES, client_id: CLIENT, redirect_uri: CB, host: APP } }]);
      expect(notice.notifyNewGrant).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, username: 'root.person', email: 'root.person@outside.example.test', clientId: CLIENT, clientName: 'Example AI', redirectUri: CB, levels: ['dev'], host: APP, widened: true });
      // a re-tick is told apart in the audit
      tokens.tickDev.mockResolvedValue({ ok: true, grantId: 41, expiresAt: EXPIRES, renewed: true });
      expect((await tick()).json.renewed).toBe(true);
      expect(db.audits[1].status).toBe('dev_reticked');
    });

    test('the person comes from the login and the row — never the body', async () => {
      await tick({ grant: 41, userId: 7, user: 7, host: 'app2.example.test', passwordVersion: 9, levels: ['dev', 'write'] });
      expect(tokens.tickDev).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, host: APP, passwordVersion: 0 });
    });

    test('no login, a session key, a machine key: refused by the staff gate before the handler', async () => {
      expect((await tick({ grant: 41 }, { token: null })).status).toBe(401);
      expect((await tick({ grant: 41 }, { token: null, headers: { 'x-readonly-api-key': 'ycro_not_a_real_key' } })).status).toBe(401);   // secret-scan: allow
      expect((await tick({ grant: 41 }, { token: null, headers: { 'x-api-key': 'yck_not_a_real_key' } })).status).toBe(401);            // secret-scan: allow
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
    });

    test('a connection\'s own token (the internal one, with the grant claim) is refused by the staff gate: a connection never widens itself', async () => {
      const internal = require('../lib/mcpInternalToken').mint({ type: 'jwt', userId: 6, username: 'root.person', user_type: 1, user_auth: 'authorized', roles: ['it', 'admin'], mcpGrant: { id: 41, clientId: 3, levels: ['read', 'dev'] } }, require('../lib/tenant').implicit());
      const r = await tick({ grant: 41 }, { token: internal, headers: elev(6) });
      expect([401, 403]).toContain(r.status);
      expect(r.json.code).not.toBe('elevation_required');
      // a connection's access token is not a staff login at all
      expect((await tick({ grant: 41 }, { token: `ycoa_${'A'.repeat(22)}`, headers: elev(6) })).status).toBe(401);
      expect(tokens.tickDev).not.toHaveBeenCalled();
      expect(tokens.ownGrant).not.toHaveBeenCalled();
    });

    test('View-as is refused, whoever is behind it', async () => {
      const viewAs = login(6, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } });
      const r = await tick({ grant: 41 }, { token: viewAs, headers: elev(6) });
      expect([r.status, r.json.code]).toEqual([403, 'not_as_someone_else']);
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
    });

    test('who may hold it is the ROW\'s answer now: staff, a superuser demoted since sign-in, a token claiming the role, a disabled superuser', async () => {
      db.settings.mcp_oauth_enabled = '1';
      for (const token of [login(7), login(7, { roles: ['staff', 'su'] })]) {
        const r = await tick({ grant: 41 }, { token, headers: elev(7) });
        expect([r.status, r.json.code, r.json.message]).toEqual([403, 'dev_not_allowed', 'Your account may not turn on the developer level.']);
      }
      db.users[6].roles = 'it,admin';
      expect((await tick({ grant: 41 }, { token: login(6, { roles: ['su'] }), headers: elev(6) })).json.code).toBe('dev_not_allowed');
      expect((await tick({ grant: 41 }, { token: login(8), headers: elev(8) })).json.code).toBe('not_authorized');
      expect(db.audits.map((a) => [a.status, a.details.reason])).toEqual(Array(3).fill(['dev_refused', 'not_allowed']));
      expect([tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0, 0]);
    });

    test.each([
      ['text', { grant: '41' }], ['a list', { grant: [41] }], ['a list of zero', { grant: [0] }], ['an object', { grant: { id: 41 } }], ['a float', { grant: 41.5 }],
      ['zero', { grant: 0 }], ['a negative', { grant: -41 }], ['past an int column', { grant: 2147483648 }], ['a boolean', { grant: true }], ['null', { grant: null }],
      ['nothing', {}], ['a list as the body', [41]], ['an exponent that is not whole', { grant: 1e-3 }],
    ])('`grant` must be a whole number — %s is refused before the database is asked anything about it', async (_what, body) => {
      const r = await tick(body);
      expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'bad_request', message: 'grant must be the connection\'s number' }]);
      expect([tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length]).toEqual([0, 0]);
    });

    test('someone else\'s connection reads the same as none; an ended one and one made on another host are said so — all before any password', async () => {
      const noPw = { token: login(6) };
      for (const id of [42, 999]) {
        const r = await tick({ grant: id }, noPw);
        expect([r.status, r.json]).toEqual([404, { status: 'error', code: 'not_found', message: 'No such connection.' }]);
      }
      tokens.ownGrant.mockResolvedValue({ ...MINE, ended: true });
      expect([(await tick({ grant: 41 }, noPw)).status, (await tick({ grant: 41 }, noPw)).json.code]).toEqual([409, 'connection_ended']);
      tokens.ownGrant.mockResolvedValue({ ...MINE, host: 'app2.example.test' });
      const wrong = await tick({ grant: 41 }, noPw);
      expect([wrong.status, wrong.json.code, wrong.json.message]).toEqual([409, 'wrong_host', 'This connection was made on app2.example.test. Open YisraCase there.']);
      expect([tokens.tickDev.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0]);
    });

    test('the reset-address rule: refused while the forgotten-password link would land in mail YisraCase reads — a recovery address outside lifts it', async () => {
      const r = await tick({ grant: 43 }, { token: login(9), headers: elev(9) });
      expect([r.status, r.json.code]).toEqual([403, 'reset_address']);
      expect(r.json.message).toMatch(/developer level may be turned on only when that link goes somewhere outside the firm's mail/);
      expect(db.audits).toEqual([expect.objectContaining({ status: 'dev_refused', details: { reason: 'reset_address', grant_id: 43, host: APP } })]);
      expect(tokens.tickDev).not.toHaveBeenCalled();
      // refused before the password is asked for
      expect((await tick({ grant: 43 }, { token: login(9) })).json.code).toBe('reset_address');
      db.users[9].recovery_email = 'inside.root@outside.example.test';
      tokens.tickDev.mockResolvedValue({ ok: true, grantId: 43, expiresAt: EXPIRES, renewed: false });
      expect((await tick({ grant: 43 }, { token: login(9), headers: elev(9) })).status).toBe(200);
      // a recovery address that is itself inside does not
      db.users[9].recovery_email = 'someone@mail.example.test';
      expect((await tick({ grant: 43 }, { token: login(9), headers: elev(9) })).json.code).toBe('reset_address');
    });

    test('the password step-up is REQUIRED: none, someone else\'s, a staff login in its place, and one made under an older password are each the 401 the shell answers with its dialog', async () => {
      db.users[6].password_version = 3;
      const cases = [
        ['none', {}, 'no_elevation'],
        ['another person\'s', elev(9, 3), 'no_elevation'],
        ['a staff login token in its place', { 'x-su-elevation': login(6) }, 'no_elevation'],
        ['junk', { 'x-su-elevation': 'not-a-token' }, 'no_elevation'],
        ['a list', { 'x-su-elevation': '["a","b"]' }, 'no_elevation'],
        ['made under an older password', elev(6, 2), 'stale_elevation'],
        ['made before the password version existed', elev(6), 'stale_elevation'],
      ];
      for (const [what, headers, reason] of cases) {
        const r = await tick({ grant: 41 }, { token: login(6, { pwv: 3 }), headers });
        expect([what, r.status, r.json]).toEqual([what, 401, { error: 'Confirm your password to turn on the developer level.', code: 'elevation_required' }]);
        expect([what, db.audits[db.audits.length - 1].details.reason]).toEqual([what, reason]);
      }
      expect([tokens.tickDev.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0]);
      // the current one passes, and its version is what the service is handed
      expect((await tick({ grant: 41 }, { token: login(6, { pwv: 0 }), headers: elev(6, 3) })).status).toBe(200);
      expect(tokens.tickDev).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, host: APP, passwordVersion: 3 });
    });

    test('SU_STEPUP=0 lifts it with every other step-up: the sign-in\'s password version is then what the service checks', async () => {
      process.env.SU_STEPUP = '0';
      expect((await tick({ grant: 41 }, { token: login(6, { pwv: 4 }) })).status).toBe(200);
      expect(tokens.tickDev).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, host: APP, passwordVersion: 4 });
    });

    test.each([
      ['not_shipped', 400, 'bad_request'], ['not_found', 404, 'not_found'], ['grant_revoked', 409, 'connection_ended'], ['jwt_version', 409, 'connection_ended'],
      ['host_mismatch', 409, 'wrong_host'], ['not_allowed', 403, 'dev_not_allowed'], ['password_changed', 403, 'sign_in_again'], ['user', 403, 'not_authorized'],
    ])('the service has the last word: its %s is a %i %s, audited, and nothing is mailed', async (reason, status, code) => {
      tokens.tickDev.mockResolvedValue({ ok: false, reason });
      const r = await tick();
      expect([r.status, r.json.code]).toEqual([status, code]);
      expect(db.audits).toEqual([expect.objectContaining({ status: 'dev_refused', details: { reason, grant_id: 41, host: APP } })]);
      expect(notice.notifyNewGrant).not.toHaveBeenCalled();
    });

    test('a mail that cannot be sent does not undo the tick', async () => {
      notice.notifyNewGrant.mockImplementation(() => { throw new Error('unit: no mailer'); });
      expect((await tick()).status).toBe(200);
    });

    test('dark, or another host: 404 and nothing is read about the connection', async () => {
      db.settings.mcp_oauth_enabled = '0';
      expect((await tick()).status).toBe(404);
      db.settings.mcp_oauth_enabled = 'su';
      expect((await tick({ grant: 41 }, asRoot({ host: 'www.example.test' }))).status).toBe(404);
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('held shipped: taking the level off', () => {
    beforeEach(() => { ship(); });

    test('one\'s own connection, no password: removed and audited — whatever the connector\'s switch says', async () => {
      db.settings.mcp_oauth_enabled = '0';
      const r = await untick();
      expect([r.status, r.json]).toEqual([200, { status: 'ok', id: 41, level: 'dev', already: false }]);
      expect(tokens.removeLevel).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, level: 'dev' });
      expect(db.audits).toEqual([{ tool: 'mcpOauth', userId: 6, route: '/api/mcp-oauth/connections/:id/levels/:level/remove', status: 'level_removed', details: { grant: 41, level: 'dev' } }]);
      // the person is the login's: nothing in the body names another
      tokens.removeLevel.mockClear();
      await call('POST', '/api/mcp-oauth/connections/41/levels/dev/remove', { userId: 7, user: 7, grant: 42, level: 'read' }, { token: login(6) });
      expect(tokens.removeLevel.mock.calls).toEqual([[db, { grantId: 41, userId: 6, level: 'dev' }]]);
      db.audits.length = 1;
      tokens.removeLevel.mockResolvedValue({ ok: true, grantId: 41, already: true });
      expect((await untick()).json.already).toBe(true);
      expect(db.audits).toHaveLength(1);
    });

    test('not one\'s own, no such connection, a level that is not the developer one, an id that is not a number: 404', async () => {
      tokens.removeLevel.mockResolvedValue({ ok: false, reason: 'not_found' });
      expect((await untick(42)).status).toBe(404);
      tokens.removeLevel.mockClear();
      for (const [id, level] of [[41, 'read'], [41, 'write'], [41, 'DEV'], ['41x', 'dev'], ['0', 'dev'], ['-1', 'dev'], ['1e3', 'dev']]) {
        const r = await untick(id, level);
        expect([id, level, r.status]).toEqual([id, level, 404]);
      }
      expect(tokens.removeLevel).not.toHaveBeenCalled();
      expect(db.audits).toEqual([]);
    });

    test('no login, View-as, a disabled person: refused', async () => {
      expect((await untick(41, 'dev', { token: null })).status).toBe(401);
      expect((await untick(41, 'dev', { token: login(6, { view_as: true, view_as_mode: 'live', act: { sub: 7, username: 'staff.person' } }) })).json.code).toBe('not_as_someone_else');
      expect((await untick(41, 'dev', { token: login(8) })).json.code).toBe('not_authorized');
      expect(tokens.removeLevel).not.toHaveBeenCalled();
    });
  });
});
