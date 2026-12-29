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
 * THE LEVEL IS OFFERED (P1c-3b: lib/mcpLevels.js lists `dev`), and every block
 * but the first runs with that module as it is. The first takes the level OFF
 * the list — replacing lib/mcpLevels.isShipped in jest's module registry, the
 * only way there is — and shows both routes inert: what a later edit to that
 * one line would leave.
 *
 *   - inert while unshipped: consent-dev answers what /consent answers for a
 *     level that has not shipped, before the body is read, and nothing is
 *     called, audited or mailed; the remove route is 404;
 *   - /consent never grants `dev`, even with the list holding it;
 *   - consent-dev: the setting; a real staff login — no session key, no
 *     machine key, no View-as, no connection's own token; the fresh row; who
 *     may hold the level; `grant` a whole number (text, a list, a float, an
 *     object are refused before anything is asked of the database); the
 *     reset-address rule; THE PASSWORD IN THE REQUEST, each time — text, not
 *     empty, bounded; checked by lib/ownPassword.js on its shared budget; a
 *     step-up token does not stand in for it; it reaches no audit row, mail,
 *     service argument, answer or log line; then one's OWN connection, live,
 *     not lapsed, on this host — nothing about a connection is said before
 *     the password is right; the service's own refusals; the audit row and
 *     the mail;
 *   - remove: one's own, no password, `dev` only.
 *
 * Every address, name and id here is made up (example.test).
 */
'use strict';

process.env.JWT_SECRET = 'mcp-dev-consent-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const MINE = { id: 41, host: APP, redirectUri: CB, clientId: CLIENT, clientName: 'Example AI', ended: false };
const EXPIRES = '2031-03-05T00:00:00.000Z';
// A made-up password and its hash at the lowest cost (a fixture, no account's).
const PW = 'not-a-real-password-fixture';   // secret-scan: allow
const PW_HASH = require('bcrypt').hashSync(PW, 4);
const NOT_SHIPPED = { status: 'error', code: 'bad_request', message: 'levels must be one or more of: read, write' };

describe('the developer level\'s routes', () => {
  let server; let base; let db; let tokens; let notice; let levelsMod;

  function makeDb() {
    const d = {
      settings: { mcp_oauth_enabled: 'su' }, audits: [], statements: [], hashReads: [], mailboxes: ['shared@mail.example.test'],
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
        if (f === 'SELECT user, username, user_auth, roles, user_type, email, recovery_email, password_version FROM users WHERE user = ?') return [d.users[params[0]] ? [{ password_version: 0, recovery_email: null, ...d.users[params[0]] }] : [], []];
        // lib/userSecrets.personWithHash: the row and the hash, read together
        if (f === 'SELECT u.user, u.username, u.user_auth, u.password_version, s.password_hash FROM users u LEFT JOIN user_secrets s ON s.user = u.user AND (u.user_type <> 2) WHERE u.user = ?') {
          d.hashReads.push(params[0]);
          const u = d.users[params[0]];
          return [u ? [{ user: u.user, username: u.username, user_auth: u.user_auth, password_version: u.versionWithHash !== undefined ? u.versionWithHash : (u.password_version || 0), password_hash: u.password_hash === undefined ? PW_HASH : u.password_hash }] : [], []];
        }
        if (f === 'SELECT user, username, user_auth, roles, user_type FROM users WHERE user = ?') return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE address = ? LIMIT 1') return [d.mailboxes.includes(params[0]) ? [{ 1: 1 }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1') return [d.mailboxes.some((m) => m.endsWith('@' + params[0])) ? [{ 1: 1 }] : [], []];
        if (f.startsWith("SELECT user, user_name, user_type, ai_as_staff FROM users WHERE user_auth LIKE 'authorized%' AND ")) return [[], []];   // no AI user to act as (AI user B1)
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

  // The level is shipped in the source: nothing is replaced, and the test would say so if that line changed.
  const ship = () => { expect([levelsMod.isShipped('dev'), levelsMod.LEVELS_SHIPPED.slice()]).toEqual([true, ['read', 'write', 'dev']]); };
  const unship = () => jest.spyOn(levelsMod, 'isShipped').mockImplementation((l) => l === 'read');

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
  // The right password rides with every tick unless the body names one (or is not an object a key can be added to).
  const tick = (body = { grant: 41 }, o = { token: login(6) }) => call('POST', '/api/mcp-oauth/consent-dev',
    body && typeof body === 'object' && !Array.isArray(body) && !('password' in body) ? { ...body, password: PW } : body, o);
  const untick = (id = 41, level = 'dev', o = { token: login(6) }) => call('POST', `/api/mcp-oauth/connections/${id}/levels/${level}/remove`, {}, o);
  const touched = () => [tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length, tokens.removeLevel.mock.calls.length, notice.notifyNewGrant.mock.calls.length, db.audits.length];

  // ─────────────────────────────────────────────────────────────────────────
  describe('were the level taken off the list: both routes are inert', () => {
    beforeEach(() => { unship(); });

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

    test('the consent pane is told nothing of developer tools, whatever the app asked for', async () => {
      tokens.readRequest.mockResolvedValue({ host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope: 'read dev', secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
      const r = await call('GET', `/api/mcp-oauth/request/${'Rq'.repeat(11)}`, undefined, { token: login(6) });
      expect([r.status, r.json.levels.map((l) => l.id), r.json.devLater]).toEqual([200, ['read'], false]);
    });
  });

  describe('as the code stands: the level is offered, and a plain consent still cannot tick it', () => {
    const reqOf = (scope) => ({ host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope, secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
    const pane = (token) => call('GET', `/api/mcp-oauth/request/${'Rq'.repeat(11)}`, undefined, { token });

    test('the one list holds dev; the metadata reads that list; the consent pane offers read alone', async () => {
      expect(levelsMod.LEVELS_SHIPPED).toEqual(['read', 'write', 'dev']);
      expect(require('../routes/mcpOauth').LEVELS_SHIPPED).toBe(levelsMod.LEVELS_SHIPPED);
      expect(require('../routes/api.mcpOauthConsent')._test.CONSENT_LEVELS).toEqual(['read', 'write']);   // write: P3, offered only while the firm's switch is on (tests/mcpWriteConsent.test.js)
      const r = await pane(login(6));
      expect([r.json.levels.map((l) => l.id), r.json.devLater]).toEqual([['read'], false]);   // the app did not ask for it
    });

    test('an app that asked for the dev scope: its holder is told where developer tools are added; nobody else is told anything', async () => {
      // user 6 holds the superuser role on the row; user 7 is authorized staff without it
      db.settings.mcp_oauth_enabled = '1';
      for (const [scope, user, said] of [
        ['read dev', 6, true], ['dev', 6, true], ['dev offline_access', 6, true],
        ['read', 6, false], ['', 6, false], ['developer', 6, false], ['read devx xdev', 6, false], ['DEV', 6, false],
        ['read dev', 7, false], ['dev', 7, false],
      ]) {
        tokens.readRequest.mockResolvedValue(reqOf(scope));
        const r = await pane(login(user));
        expect([scope, user, r.status, r.json.devLater, r.json.levels.map((l) => l.id)]).toEqual([scope, user, 200, said, ['read']]);
      }
    });

    test('/consent with the app having asked for dev: `read` is approved and a connection made; dev in the ticks is refused for superuser and staff alike', async () => {
      db.settings.mcp_oauth_enabled = '1';
      tokens.readRequest.mockResolvedValue(reqOf('read dev'));
      tokens.approveRequest.mockResolvedValue({ ok: true, grantId: 31, redirectUrl: `${CB}?code=x` });
      for (const o of [asRoot(), { token: login(7) }]) {
        for (const levels of [['dev'], ['read', 'dev']]) {
          const no = await call('POST', '/api/mcp-oauth/consent', { request: 'Rq'.repeat(11), approve: true, levels }, o);
          expect([levels, no.status, no.json]).toEqual([levels, 400, NOT_SHIPPED]);
        }
        expect(tokens.approveRequest).not.toHaveBeenCalled();
        const yes = await call('POST', '/api/mcp-oauth/consent', { request: 'Rq'.repeat(11), approve: true, levels: ['read'] }, o);
        expect([yes.status, yes.json]).toEqual([200, { status: 'ok', redirectUrl: `${CB}?code=x` }]);
        expect(tokens.approveRequest.mock.calls[0][1].levels).toEqual(['read']);
        tokens.approveRequest.mockClear();
      }
      expect(tokens.tickDev).not.toHaveBeenCalled();
    });

    test('consent-dev for a person who may not hold the level: refused, nothing asked of the connection, no password asked', async () => {
      db.settings.mcp_oauth_enabled = '1';
      const r = await tick({ grant: 41 }, { token: login(7) });
      expect([r.status, r.json.code]).toEqual([403, 'dev_not_allowed']);
      expect([tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0, 0]);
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
        for (const levels of [['dev'], ['read', 'dev']]) expect([levels, await post(levels)]).toEqual([levels, { status: 400, json: { ...NOT_SHIPPED, message: 'levels must be one or more of: read' } }]);
        expect(approve).not.toHaveBeenCalled();
        expect((await post(['read'])).status).toBe(200);
        expect(approve.mock.calls[0][1].levels).toEqual(['read']);
      } finally { await new Promise((r) => s2.close(r)); }
    } finally { jest.dontMock('../lib/mcpLevels'); }
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('held shipped: consent-dev', () => {
    beforeEach(() => { ship(); });

    test('a superuser, with their password in the request, on their own live connection: ticked, audited, mailed as a widening', async () => {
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

    test('with the right password: someone else\'s connection reads the same as none; an ended one, a lapsed one and one made on another host are said so', async () => {
      for (const id of [42, 999]) {
        const r = await tick({ grant: id });
        expect([r.status, r.json]).toEqual([404, { status: 'error', code: 'not_found', message: 'No such connection.' }]);
      }
      tokens.ownGrant.mockResolvedValue({ ...MINE, ended: true });
      expect([(await tick()).status, (await tick()).json.code]).toEqual([409, 'connection_ended']);
      // a connection that no longer works (no key left): refused in its own words, the service not asked
      tokens.ownGrant.mockResolvedValue({ ...MINE, lapsed: true });
      const lapsed = await tick();
      expect([lapsed.status, lapsed.json]).toEqual([409, { status: 'error', code: 'connection_lapsed', message: 'This connection no longer works. Connect the AI app again, then turn the developer level on.' }]);
      tokens.ownGrant.mockResolvedValue({ ...MINE, host: 'app2.example.test' });
      const wrong = await tick();
      expect([wrong.status, wrong.json.code, wrong.json.message]).toEqual([409, 'wrong_host', 'This connection was made on app2.example.test. Open YisraCase there.']);
      expect(tokens.tickDev).not.toHaveBeenCalled();
    });

    test('WITHOUT the right password nothing is said about any connection: one\'s own, someone else\'s, none, ended, lapsed, another host — each the same refusal, the connection never looked up', async () => {
      const states = [null, { ...MINE }, { ...MINE, ended: true }, { ...MINE, lapsed: true }, { ...MINE, host: 'app2.example.test' }];
      const answers = [];
      for (const st of states) {
        tokens.ownGrant.mockResolvedValue(st);
        for (const id of [41, 42]) {
          const r = await tick({ grant: id, password: 'a-wrong-word' });
          answers.push(JSON.stringify([r.status, r.json]));
        }
      }
      expect([...new Set(answers)]).toEqual([JSON.stringify([403, { status: 'error', code: 'bad_password', message: 'That is not your current password.' }])]);
      expect([tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0, 0]);
      // and with none at all: the same for every connection, before even the hash is read
      for (const id of [41, 42, 999]) {
        const r = await tick({ grant: id, password: undefined });
        expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'password_required', message: 'Enter your current password to turn on the developer level.' }]);
      }
      expect(tokens.ownGrant).not.toHaveBeenCalled();
    });

    test('the reset-address rule: refused while the forgotten-password link would land in mail YisraCase reads — a recovery address outside lifts it', async () => {
      const r = await tick({ grant: 43 }, { token: login(9) });
      expect([r.status, r.json.code]).toEqual([403, 'reset_address']);
      expect(r.json.message).toBe(require('../routes/api.mcpOauthConsent')._test.DEV_RESET_FIX);
      expect(db.audits).toEqual([expect.objectContaining({ status: 'dev_refused', details: { reason: 'reset_address', grant_id: 43, host: APP } })]);
      // it is about the person: said before the password is checked, so nobody types one to be told no — and no try is spent
      expect((await tick({ grant: 43, password: 'a-wrong-word' }, { token: login(9) })).json.code).toBe('reset_address');
      expect(db.hashReads).toEqual([]);
      db.users[9].recovery_email = 'someone@outside.example.test';
      expect((await tick({ grant: 43 }, { token: login(9) })).status).toBe(200);
      db.users[9].recovery_email = 'someone@mail.example.test';
      expect((await tick({ grant: 43 }, { token: login(9) })).json.code).toBe('reset_address');
    });

    test.each([
      ['missing', { grant: 41, password: undefined }, 400, 'password_required'],
      ['null', { grant: 41, password: null }, 400, 'password_required'],
      ['empty', { grant: 41, password: '' }, 400, 'password_required'],
      ['a number', { grant: 41, password: 0 }, 400, 'password_required'],
      ['a list holding the right one', { grant: 41, password: [PW] }, 400, 'password_required'],
      ['an object', { grant: 41, password: { toString: 'x' } }, 400, 'password_required'],
      ['true', { grant: 41, password: true }, 400, 'password_required'],
      ['longer than the bound', { grant: 41, password: 'p'.repeat(1025) }, 400, 'bad_request'],
    ])('`password` must be text, not empty, bounded — %s is refused before the hash is read, no try spent, nothing audited', async (_what, body, status, code) => {
      const r = await tick(body);
      expect([r.status, r.json.code]).toEqual([status, code]);
      expect(db.hashReads).toEqual([]);
      expect(touched()).toEqual([0, 0, 0, 0, 0]);
    });

    test('a password of exactly the bound is checked (and is wrong); the right one passes and hands on the version read WITH the hash — never the sign-in\'s', async () => {
      db.users[6].password_version = 3;
      const atBound = await tick({ grant: 41, password: 'p'.repeat(1024) });
      expect([atBound.status, atBound.json]).toEqual([403, { status: 'error', code: 'bad_password', message: 'That is not your current password.' }]);
      expect(db.audits).toEqual([{ tool: 'mcpOauth', userId: 6, route: '/api/mcp-oauth/consent-dev', status: 'dev_refused', details: { reason: 'bad_password', grant_id: 41, host: APP } }]);
      expect(tokens.tickDev).not.toHaveBeenCalled();
      expect((await tick({ grant: 41 }, { token: login(6, { pwv: 9 }) })).status).toBe(200);
      expect(tokens.tickDev).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, host: APP, passwordVersion: 3 });
    });

    test('the version handed to the service is the one read WITH the hash the password was checked against — not the gate\'s earlier read of the row, when the two differ', async () => {
      // a password changed between the two reads: the gate saw version 5, the row read with the hash holds 6
      db.users[6].password_version = 5;
      db.users[6].versionWithHash = 6;
      expect((await tick({ grant: 41 }, { token: login(6, { pwv: 5 }) })).status).toBe(200);
      expect(db.hashReads).toEqual([6]);
      expect(tokens.tickDev).toHaveBeenCalledTimes(1);
      expect(tokens.tickDev).toHaveBeenCalledWith(db, { grantId: 41, userId: 6, host: APP, passwordVersion: 6 });
    });

    test('a password confirmed for something else does not count: a step-up token — the current one, under either setting of SU_STEPUP — without the password is refused, and with a wrong one too', async () => {
      db.users[6].password_version = 2;
      for (const sw of [undefined, '0']) {
        if (sw === undefined) delete process.env.SU_STEPUP; else process.env.SU_STEPUP = sw;
        const none = await tick({ grant: 41, password: undefined }, { token: login(6, { pwv: 2 }), headers: elev(6, 2) });
        expect([sw, none.status, none.json.code]).toEqual([sw, 400, 'password_required']);
        const wrong = await tick({ grant: 41, password: 'a-wrong-word' }, { token: login(6, { pwv: 2 }), headers: elev(6, 2) });
        expect([sw, wrong.status, wrong.json.code]).toEqual([sw, 403, 'bad_password']);
      }
      expect([tokens.ownGrant.mock.calls.length, tokens.tickDev.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0, 0]);
      // and the route never answers the 401 the shell would meet with its own dialog
      expect(fs.readFileSync(path.join(__dirname, '../routes/api.mcpOauthConsent.js'), 'utf8').split("router.post('/api/mcp-oauth/consent-dev'")[1]).not.toMatch(/elevat|status\(401\)|x-su-elevation/i);
    });

    test('a person with no password set, or whose row is gone or disabled by the time the hash is read: refused, nothing ticked', async () => {
      db.users[6].password_hash = null;
      expect((await tick()).json.code).toBe('bad_password');
      delete db.users[6].password_hash;
      const real = db.query;
      db.query = async (sql, params) => (String(sql).includes('LEFT JOIN user_secrets') ? [[], []] : real(sql, params));
      expect((await tick()).json.code).toBe('not_authorized');
      db.query = async (sql, params) => (String(sql).includes('LEFT JOIN user_secrets') ? [[{ user: 6, username: 'root.person', user_auth: 'disabled', password_version: 0, password_hash: PW_HASH }], []] : real(sql, params));
      expect((await tick()).json.code).toBe('not_authorized');
      expect(tokens.tickDev).not.toHaveBeenCalled();
    });

    test('the tries are ONE budget with the other password-confirmed routes (lib/ownPassword.js): ten per person, right or wrong — then 429, the hash not read, and the right password does not pass', async () => {
      const own = require('../lib/ownPassword');
      // seven tries spent elsewhere (the recovery address, a staff-email change, a password change call this same function)
      const elsewhere = { headers: {}, socket: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1' };
      for (let i = 0; i < 7; i++) expect(await own.verifyOwnPassword(elsewhere, { user: 6, password_hash: PW_HASH }, 'a-wrong-word')).toBe('bad');
      for (let i = 0; i < 3; i++) expect((await tick({ grant: 41, password: 'a-wrong-word' })).json.code).toBe('bad_password');
      const reads = db.hashReads.length;
      const locked = await tick();
      expect([locked.status, locked.json]).toEqual([429, { status: 'error', code: 'slow_down', message: 'Too many tries. Wait 15 minutes.' }]);
      expect(tokens.tickDev).not.toHaveBeenCalled();
      expect(db.hashReads.length).toBe(reads + 1);   // the row is read, the limit is counted first inside the helper: nothing is compared
      // another person's budget is their own
      db.users[9].recovery_email = 'someone@outside.example.test';
      expect((await tick({ grant: 43 }, { token: login(9) })).status).toBe(200);
      // and the route's source has no password check or limiter of its own
      const src = fs.readFileSync(path.join(__dirname, '../routes/api.mcpOauthConsent.js'), 'utf8');
      expect(src).not.toMatch(/bcrypt/);
      expect(src.split('verifyOwnPassword(').length - 1).toBe(2);   // consent-dev's, and /consent's for the write level (tests/mcpWriteConsent.test.js)
    });

    test('the password is in no audit row, no mail, no argument of the service, no answer, no log line — and the request log would record it as a secret', async () => {
      const seen = [];
      for (const m of ['log', 'info', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { seen.push(a.map(String).join(' ')); });
      const WRONG = 'a-wrong-word-to-look-for';
      const answers = [await tick(), await tick({ grant: 41, password: WRONG }), await tick({ grant: 42 })];
      tokens.tickDev.mockResolvedValue({ ok: false, reason: 'password_changed' });
      answers.push(await tick());
      const everything = JSON.stringify([db.audits, tokens.tickDev.mock.calls.map((c) => c[1]), tokens.ownGrant.mock.calls.map((c) => c.slice(1)), notice.notifyNewGrant.mock.calls.map((c) => c[1]), answers.map((a) => a.text), seen]);
      expect(db.audits.length).toBeGreaterThanOrEqual(3);
      for (const word of [PW, WRONG, PW_HASH]) expect(everything).not.toContain(word);
      // the request log (lib/auditShape.js) records the body's shape: a key named `password` is "[secret]"
      const shaped = JSON.stringify(require('../lib/auditShape').shapeTop({ grant: 41, password: PW }));
      expect(shaped).not.toContain(PW);
      expect(shaped).toContain('[secret]');
    });

    test.each([
      ['not_shipped', 400, 'bad_request'], ['not_found', 404, 'not_found'], ['grant_revoked', 409, 'connection_ended'], ['jwt_version', 409, 'connection_ended'], ['grant_lapsed', 409, 'connection_lapsed'],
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

    test('not one\'s own, no such connection, a level that cannot be taken off here, an id that is not a number: 404', async () => {
      tokens.removeLevel.mockResolvedValue({ ok: false, reason: 'not_found' });
      expect((await untick(42)).status).toBe(404);
      tokens.removeLevel.mockClear();
      for (const [id, level] of [[41, 'read'], [41, 'send'], [41, 'WRITE'], [41, 'DEV'], ['41x', 'dev'], ['0', 'dev'], ['-1', 'dev'], ['1e3', 'dev']]) {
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
