// tests/mcpOauthConsent.test.js
//
/**
 * The MCP OAuth consent routes (routes/api.mcpOauthConsent.js) and the
 * new-connection email (services/mcpOauthNotice.js).
 *
 * The routes are the REAL router behind the REAL staff gate (a JWT signed
 * here with a throwaway secret). services/mcpOauthTokens is spied — its own
 * suites (mcpOauthTokens.test.js, .mysql.test.js) hold what approve and
 * decline do; what is held HERE is who may reach them and with what:
 *   - dark → 404 and nothing called; another host → 404;
 *   - 'su' mode → superusers only, judged from the users ROW, not the token;
 *   - no machine key, no View-as, no disabled user;
 *   - the user id is the login's, never the body's; the host is the request's;
 *   - only shipped levels; `approve` a real boolean;
 *   - a reset address YisraCase reads: a superuser is refused, anyone else
 *     must send resetRiskAck === true, and it is recorded on the grant;
 *   - the reset address is the recovery address when one is set, else the
 *     staff address;
 *   - a superuser approves only with a live password step-up of their own;
 *   - answers are JSON, never a redirect, and the one 401 is the step-up's;
 *   - the email goes out only after an approval, with no secret in it.
 *
 * Every address, name and id here is made up (example.test).
 */
'use strict';

process.env.JWT_SECRET = 'mcp-oauth-consent-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const REQ = 'Rq'.repeat(11);                     // 22 characters, the shape of a request id
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const BACK = `${CB}?code=ycoc_not_a_real_code&state=st-1&iss=https%3A%2F%2F${APP}`;
const SHOWN = { host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope: 'read', secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] };

describe('the consent routes', () => {
  let server; let base; let db; let tokens; let notice;

  function makeDb() {
    const d = {
      settings: { mcp_oauth_enabled: '1' }, audits: [], statements: [], mailboxes: ['shared@mail.example.test'],
      users: {
        6: { user: 6, username: 'root.person', user_auth: 'authorized', roles: 'it,admin,su', email: 'root.person@outside.example.test' },
        7: { user: 7, username: 'staff.person', user_auth: 'authorized', roles: 'staff', email: 'staff.person@outside.example.test' },
        8: { user: 8, username: 'gone.person', user_auth: 'disabled', roles: 'staff', email: 'gone.person@outside.example.test' },
      },
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push(f);
        if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []];
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], route: params[3], status: params[5], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
        if (f === 'SELECT user, username, user_auth, roles, user_type, email, recovery_email, password_version FROM users WHERE user = ?') return [d.users[params[0]] ? [{ password_version: 0, ...d.users[params[0]] }] : [], []];
        // AI user B1: the AI users a superuser may connect an app as — asked for a superuser only (none here)
        if (f.startsWith("SELECT user, user_name, user_type, ai_as_staff FROM users WHERE user_auth LIKE 'authorized%' AND ")) return [d.aiUsers || [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE address = ? LIMIT 1') return [d.mailboxes.includes(params[0]) ? [{ 1: 1 }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1') return [d.mailboxes.some((m) => m.endsWith('@' + params[0])) ? [{ 1: 1 }] : [], []];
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
    require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: 'www.example.test', is_primary: 1 }, { id: 3, hostname: APP, role: 'app' }, { id: 4, hostname: 'app2.example.test', role: 'app' }] });
    tokens = require('../services/mcpOauthTokens');
    jest.spyOn(tokens, 'readRequest').mockResolvedValue({ ...SHOWN });
    jest.spyOn(tokens, 'approveRequest').mockResolvedValue({ ok: true, grantId: 31, redirectUrl: BACK });
    jest.spyOn(tokens, 'declineRequest').mockResolvedValue({ ok: true, redirectUrl: `${CB}?error=access_denied&state=st-1` });
    notice = require('../services/mcpOauthNotice');
    jest.spyOn(notice, 'notifyNewGrant').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/api.mcpOauthConsent'));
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
  const show = (o) => call('GET', `/api/mcp-oauth/request/${REQ}`, undefined, o);
  const answer = (body, o) => call('POST', '/api/mcp-oauth/consent', { request: REQ, approve: true, levels: ['read'], ...body }, o);
  // A superuser's approval carries their password step-up (15 minutes, per tab).
  const elev = (sub = 6, pwv) => ({ 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(sub, undefined, pwv) });
  const asRoot = () => ({ token: login(6), headers: elev(6) });
  const calls = () => [tokens.readRequest.mock.calls.length, tokens.approveRequest.mock.calls.length, tokens.declineRequest.mock.calls.length, notice.notifyNewGrant.mock.calls.length];

  // ── who may reach them ────────────────────────────────────────────────────
  test.each([[undefined], ['0'], [''], ['true']])('dark (%p): both routes 404 and nothing is called', async (v) => {
    if (v === undefined) delete db.settings.mcp_oauth_enabled; else db.settings.mcp_oauth_enabled = v;
    expect((await show()).status).toBe(404);
    expect((await answer()).status).toBe(404);
    expect((await answer({}, { token: login(6) })).status).toBe(404);
    expect(calls()).toEqual([0, 0, 0, 0]);
    expect(db.audits).toEqual([]);
  });

  test('a host that is not an app host: 404, the setting is not read', async () => {
    for (const host of ['www.example.test', 'nobody.example.test']) {
      expect((await show({ host })).status).toBe(404);
      expect((await answer({}, { host })).status).toBe(404);
    }
    expect(db.statements.filter((s) => s.includes('app_settings'))).toEqual([]);
    expect(calls()).toEqual([0, 0, 0, 0]);
  });

  test('no login, or a machine key: refused by the staff gate before the handler', async () => {
    expect((await show({ token: null })).status).toBe(401);
    expect((await answer({}, { token: null })).status).toBe(401);
    expect((await answer({}, { token: null, headers: { 'x-api-key': 'yck_not_a_real_key' } })).status).toBe(401);   // secret-scan: allow
    expect(calls()).toEqual([0, 0, 0, 0]);
  });

  test('View-as (live) is refused: an AI app is connected only as yourself', async () => {
    const viewAs = login(7, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } });
    const r = await show({ token: viewAs });
    expect([r.status, r.json.code]).toEqual([403, 'not_as_someone_else']);
    const a = await answer({}, { token: viewAs });
    expect([a.status, a.json.code]).toEqual([403, 'not_as_someone_else']);
    expect(calls()).toEqual([0, 0, 0, 0]);
  });

  test('a user disabled since their login, or gone, is refused — the ROW decides, not the token', async () => {
    for (const sub of [8, 99]) {
      const r = await answer({}, { token: login(sub) });
      expect([r.status, r.json.code]).toEqual([403, 'not_authorized']);
    }
    expect(calls()).toEqual([0, 0, 0, 0]);
  });

  test("mode 'su': a superuser by the users row may; staff may not — and a token CLAIMING su is not believed", async () => {
    db.settings.mcp_oauth_enabled = 'su';
    expect((await show({ token: login(6) })).status).toBe(200);
    expect((await answer({}, asRoot())).status).toBe(200);
    for (const token of [login(7), login(7, { roles: ['staff', 'su'] })]) {
      const g = await show({ token });
      expect([g.status, g.json.code]).toEqual([403, 'not_open_yet']);
      const r = await answer({}, { token });
      expect([r.status, r.json.code]).toEqual([403, 'not_open_yet']);
    }
    expect(tokens.approveRequest).toHaveBeenCalledTimes(1);
    // An AI user's row that somehow holds su is not a superuser (lib/userKind.js): the row's kind is read with its roles.
    db.users[9] = { user: 9, username: 'helper', user_type: 2, user_auth: 'authorized', roles: 'staff,su', email: 'helper@outside.example.test' };
    const helper = { token: login(9, { roles: ['staff', 'su'] }) };
    const g = await show(helper);
    expect([g.status, g.json.code]).toEqual([403, 'not_open_yet']);
    const r = await answer({}, { ...helper, headers: elev(9) });
    expect([r.status, r.json.code]).toEqual([403, 'not_open_yet']);
    expect(tokens.approveRequest).toHaveBeenCalledTimes(1);
    db.users[9].user_type = 1;                         // the same row as a person is one
    expect((await show(helper)).status).toBe(200);
    db.users[6].roles = 'it,admin';                    // no longer a superuser; the login still says nothing either way
    expect((await answer({}, { token: login(6, { roles: ['su'] }) })).status).toBe(403);
  });

  test('the per-person limiter: 30 a minute, then 429 — another person is not stopped', async () => {
    const t = login(7);
    const rs = await Promise.all(Array.from({ length: 30 }, () => show({ token: t })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    const over = await show({ token: t });
    expect([over.status, over.json.code]).toEqual([429, 'slow_down']);
    expect((await show({ token: login(6) })).status).toBe(200);
  });

  // ── what the pane is shown ────────────────────────────────────────────────
  test('the mobile survey draws the pane with the words the route sends: its fixture holds the read level word for word', () => {
    const fixture = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../scripts/mobile-survey/fixtures/api/mcp-oauth/request/SurveyRequestId0000001.json'), 'utf8'));
    const { LEVEL_TEXT } = require('../routes/api.mcpOauthConsent')._test;
    expect(fixture.levels).toEqual([{ id: 'read', ...LEVEL_TEXT.read }, { id: 'write', ...LEVEL_TEXT.write, password: true }]);   // the write level too (P3): the survey ticks it
    expect(LEVEL_TEXT.read.text.length).toBeGreaterThan(200);
  });

  test('GET: the verified return address, the app, the levels on offer, the person — and nothing is spent', async () => {
    const r = await show();
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.json).toEqual({
      status: 'ok',
      request: { redirectUri: CB, clientHost: 'ai.example.test', clientId: CLIENT, clientName: 'Example AI', loopbackOnly: false, secondsLeft: 540, appHost: APP },
      user: { username: 'staff.person', email: 'staff.person@outside.example.test' },
      levels: [{ id: 'read', label: 'Look things up', text: 'Cases, contacts, appointments, tasks, the manual. It sees what you can see. It can also make tasks for staff (whoever gets a task is emailed, and texted if they allow texts), alert IT and, where the firm has set it up, email staff, the firm\'s own addresses and its YisraCase mailboxes, each under your name.' }],
      reset: { inside: false, to: 'staff.person@outside.example.test', refused: false, fix: null },
      devLater: false,                                             // the app did not ask for developer tools (tests/mcpDevConsent.test.js holds the rest)
    });
    expect(tokens.readRequest).toHaveBeenCalledWith(db, REQ);
    expect(calls()).toEqual([1, 0, 0, 0]);
  });

  test('GET: a client whose every return address is on this computer is flagged; one hosted address is enough not to be', async () => {
    tokens.readRequest.mockResolvedValue({ ...SHOWN, redirectUri: 'http://localhost:4455/callback', clientRedirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'] });
    expect((await show()).json.request.loopbackOnly).toBe(true);
    tokens.readRequest.mockResolvedValue({ ...SHOWN, clientRedirectUris: ['http://localhost/callback', CB] });
    expect((await show()).json.request.loopbackOnly).toBe(false);
    tokens.readRequest.mockResolvedValue({ ...SHOWN, clientRedirectUris: ['http://localhost.evil.example.test/callback'] });
    expect((await show()).json.request.loopbackOnly).toBe(false);
    tokens.readRequest.mockResolvedValue({ ...SHOWN, clientRedirectUris: [] });
    expect((await show()).json.request.loopbackOnly).toBe(false);
  });

  test('GET: unknown, answered or expired → 410 with how to start again; made on another app host → 409', async () => {
    tokens.readRequest.mockResolvedValue(null);
    const gone = await show();
    expect([gone.status, gone.json.code]).toEqual([410, 'request_gone']);
    expect(gone.json.message).toMatch(/Start again from your AI app/);
    tokens.readRequest.mockResolvedValue({ ...SHOWN, host: 'app2.example.test' });
    const wrong = await show();
    expect([wrong.status, wrong.json.code]).toEqual([409, 'wrong_host']);
    expect(wrong.json.request).toBeUndefined();
  });

  // ── the answer ────────────────────────────────────────────────────────────
  test('approve: the service gets the LOGIN\'s user, the REQUEST\'s host and the levels; the answer is JSON with the address', async () => {
    const r = await answer({ userId: 6, user: 6, host: 'app2.example.test' });       // body fields a forger would add
    expect([r.status, r.json]).toEqual([200, { status: 'ok', redirectUrl: BACK }]);
    expect(r.headers.get('location')).toBe(null);
    expect(tokens.approveRequest).toHaveBeenCalledTimes(1);
    expect(tokens.approveRequest.mock.calls[0]).toEqual([db, { requestId: REQ, userId: 7, host: APP, levels: ['read'], resetRiskAck: false, passwordVersion: 0 }]);
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ tool: 'mcpOauth', userId: 7, route: '/api/mcp-oauth/consent', status: 'consent_approved',
      details: { grant_id: 31, client_id: CLIENT, redirect_uri: CB, levels: ['read'], reset_risk_ack: false, host: APP } });
    expect(db.audits[0].raw).not.toContain(REQ);
    expect(db.audits[0].raw).not.toContain('ycoc_');
  });

  test('approve: the email follows, once, with who / what / where — and no code, state or request id', async () => {
    await answer();
    expect(notice.notifyNewGrant).toHaveBeenCalledTimes(1);
    const [dbArg, g] = notice.notifyNewGrant.mock.calls[0];
    expect(dbArg).toBe(db);
    expect(g).toEqual({ grantId: 31, userId: 7, username: 'staff.person', email: 'staff.person@outside.example.test', clientId: CLIENT, clientName: 'Example AI', redirectUri: CB, levels: ['read'], host: APP });
    expect(JSON.stringify(g)).not.toMatch(/ycoc_|st-1|Rq/);
  });

  test('a failing email does not fail the connection', async () => {
    notice.notifyNewGrant.mockImplementation(() => { throw new Error('smtp down'); });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await answer()).json).toEqual({ status: 'ok', redirectUrl: BACK });
    expect(spy).toHaveBeenCalled();
  });

  test('decline: spent as declined by the login\'s user on the request\'s host; no grant, no email', async () => {
    const r = await answer({ approve: false, levels: undefined });
    expect([r.status, r.json]).toEqual([200, { status: 'ok', redirectUrl: `${CB}?error=access_denied&state=st-1` }]);
    expect(tokens.declineRequest.mock.calls).toEqual([[db, { requestId: REQ, userId: 7, host: APP }]]);
    expect(calls()).toEqual([1, 0, 1, 0]);
    expect(db.audits.map((a) => a.status)).toEqual(['consent_declined']);
  });

  test.each([
    ['approve missing', { approve: undefined }],
    ['approve a string', { approve: 'true' }],
    ['approve 1', { approve: 1 }],
    ['request missing', { request: undefined }],
    ['request an array', { request: [REQ] }],
    ['no levels', { levels: undefined }],
    ['levels empty', { levels: [] }],
    ['levels a string', { levels: 'read' }],
    ['a level not shipped', { levels: ['read', 'send'] }],
    ['dev', { levels: ['dev'] }],
    ['a level twice', { levels: ['read', 'read'] }],
    ['a level that is not a string', { levels: [['read']] }],
    ['an unknown level', { levels: ['admin'] }],
  ])('a malformed answer (%s) is a 400 and reaches nothing', async (_n, body) => {
    const r = await answer(body);
    expect([r.status, r.json.code]).toEqual([400, 'bad_request']);
    expect(calls()).toEqual([0, 0, 0, 0]);
  });

  test.each([
    ['request_unknown', 410, 'request_gone'],
    ['request_used', 410, 'request_gone'],
    ['request_expired', 410, 'request_gone'],
    ['host_mismatch', 409, 'wrong_host'],
    ['user', 403, 'not_authorized'],
    ['password_changed', 403, 'sign_in_again'],
    ['levels', 400, 'bad_request'],
  ])('the service refuses (%s): %i %s, audited, no email — for an approval and a decline', async (reason, status, code) => {
    tokens.approveRequest.mockResolvedValue({ ok: false, reason });
    tokens.declineRequest.mockResolvedValue({ ok: false, reason });
    for (const body of [{}, { approve: false }]) {
      const r = await answer(body);
      expect([r.status, r.json.code]).toEqual([status, code]);
      expect(r.json.redirectUrl).toBeUndefined();
    }
    expect(notice.notifyNewGrant).not.toHaveBeenCalled();
    expect(db.audits.map((a) => [a.status, a.details.reason])).toEqual([['consent_refused', reason], ['consent_refused', reason]]);
  });

  test('the request is answered on its own app host — checked HERE too, before the service: another host 409, gone 410, for yes and for no', async () => {
    for (const body of [{}, { approve: false }]) {
      tokens.readRequest.mockResolvedValue({ ...SHOWN, host: 'app2.example.test' });
      const wrong = await answer(body);
      expect([wrong.status, wrong.json.code]).toEqual([409, 'wrong_host']);
      tokens.readRequest.mockResolvedValue(null);
      const gone = await answer(body);
      expect([gone.status, gone.json.code]).toEqual([410, 'request_gone']);
    }
    expect(calls().slice(1)).toEqual([0, 0, 0]);
    expect(db.audits.map((a) => [a.status, a.details.reason])).toEqual([['consent_refused', 'host_mismatch'], ['consent_refused', 'host_mismatch']]);
    tokens.readRequest.mockResolvedValue({ ...SHOWN });
    expect((await answer({}, { host: 'app2.example.test' })).status).toBe(409);      // the same request, reached through the other app host
  });

  test('View-as in every form is refused: read-only, live, and one whose actor is unreadable', async () => {
    for (const extra of [{ view_as: true, view_as_mode: 'readonly', act: { sub: 6, username: 'root.person' } }, { view_as: true, view_as_mode: 'live', act: { sub: 6, username: 'root.person' } }, { view_as: true, act: 'nobody' }, { view_as: true }]) {
      const r = await show({ token: login(7, extra) });
      expect([r.status, r.json.code]).toEqual([403, 'not_as_someone_else']);
      expect((await answer({}, { token: login(7, extra) })).status).toBe(403);
    }
    expect(calls()).toEqual([0, 0, 0, 0]);
  });

  test('no answer of these routes is a redirect, and the ONE 401 is the password step-up (the shell reads any other 401 as an expired login)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/api.mcpOauthConsent.js'), 'utf8').replace(/\/\/.*$/gm, '');
    expect(src).not.toMatch(/fail\(res,\s*401/);
    const lines = src.split('\n').filter((l) => /status\(\s*401\s*\)/.test(l));
    expect(lines).toHaveLength(1);   // /consent's alone: consent-dev takes the password in its request and never answers 401 (tests/mcpDevConsent.test.js)
    for (const l of lines) expect(l).toMatch(/code: 'elevation_required'/);
    expect(src).not.toMatch(/\.redirect\(/);
  });

  // ── the password step-up ──────────────────────────────────────────────────
  describe('a superuser approves only with their own live password step-up', () => {
    const root = () => ({ token: login(6) });

    test('no step-up: 401 elevation_required (the code the shell answers with its password dialog), audited, nothing spent', async () => {
      const r = await answer({}, root());
      expect([r.status, r.json.code]).toEqual([401, 'elevation_required']);
      expect(calls().slice(1)).toEqual([0, 0, 0]);
      expect(db.audits.map((a) => [a.status, a.details.reason])).toEqual([['consent_refused', 'no_elevation']]);
    });

    test('someone else\'s step-up, a session token offered as one, and rubbish are all refused', async () => {
      for (const h of [elev(7), { 'x-su-elevation': login(6) }, { 'x-su-elevation': 'nope' }, { 'x-su-elevation': '' }]) {
        const r = await answer({}, { token: login(6), headers: h });
        expect([r.status, r.json.code]).toEqual([401, 'elevation_required']);
      }
      expect(calls().slice(1)).toEqual([0, 0, 0]);
    });

    test('with it: approved', async () => {
      expect((await answer({}, asRoot())).status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1]).toMatchObject({ userId: 6 });
    });

    test('looking and declining need none; neither does someone who is not a superuser', async () => {
      expect((await show(root())).status).toBe(200);
      expect((await answer({ approve: false }, root())).status).toBe(200);
      expect((await answer()).status).toBe(200);
    });

    test('a bad request is told so BEFORE a password is asked for', async () => {
      const r = await answer({ levels: ['send'] }, root());
      expect([r.status, r.json.code]).toEqual([400, 'bad_request']);
    });

    // ── which password is behind the approval (users.password_version) ─────
    const given = () => tokens.approveRequest.mock.calls.map((c) => c[1].passwordVersion);

    test('what the service is handed: the SIGN-IN\'s password version for staff; the STEP-UP\'s for a superuser; 0 where a token has no claim', async () => {
      db.users[7].password_version = 4;
      expect((await answer({}, { token: login(7, { pwv: 4 }) })).status).toBe(200);
      expect((await answer({}, { token: login(7, { pwv: 3 }) })).status).toBe(200);     // the route does not judge a sign-in: the service does, under its lock
      expect((await answer({}, { token: login(7) })).status).toBe(200);
      expect((await answer({}, { token: login(7, { pwv: '4' }) })).status).toBe(200);   // not a whole number: no claim
      // staff offering a step-up (theirs or not): it is not read
      expect((await answer({}, { token: login(7, { pwv: 3 }), headers: elev(7, 4) })).status).toBe(200);
      db.users[6].password_version = 2;
      expect((await answer({}, { token: login(6, { pwv: 1 }), headers: elev(6, 2) })).status).toBe(200);   // an old sign-in, the password given again since
      expect(given()).toEqual([4, 3, 0, 0, 3, 2]);
    });

    test('a step-up checked against an OLD password is answered like none: asked again, audited as stale, nothing spent', async () => {
      db.users[6].password_version = 2;
      for (const h of [elev(6, 1), elev(6, 3), elev(6), elev(6, '2')]) {     // older, "newer", no claim, a claim that is not a number
        const r = await answer({}, { token: login(6, { pwv: 2 }), headers: h });
        expect([r.status, r.json.code]).toEqual([401, 'elevation_required']);
      }
      expect(calls().slice(1)).toEqual([0, 0, 0]);
      expect(db.audits.map((a) => [a.status, a.details.reason])).toEqual(Array(4).fill(['consent_refused', 'stale_elevation']));
      // never changed since the column: a step-up from before the claim existed still counts
      db.users[6].password_version = 0;
      expect((await answer({}, { token: login(6), headers: elev(6) })).status).toBe(200);
      // …including one signed before this code, which carries no claim at all
      const { pwv, iat, exp, ...old } = jwt.decode(elev(6)['x-su-elevation']);
      expect(pwv).toBe(0);
      const before = { 'x-su-elevation': jwt.sign(old, process.env.JWT_SECRET, { expiresIn: '5m' }) };
      expect((await answer({}, { token: login(6), headers: before })).status).toBe(200);
      db.users[6].password_version = '2';                                    // however the driver hands the number over
      expect((await answer({}, { token: login(6), headers: elev(6, 2) })).status).toBe(200);
      expect(given()).toEqual([0, 0, 2]);
    });

    test('the service has the last word: password_changed → 403 with how to fix it, audited, no email', async () => {
      tokens.approveRequest.mockResolvedValue({ ok: false, reason: 'password_changed' });
      const r = await answer({}, asRoot());
      expect([r.status, r.json]).toEqual([403, { status: 'error', code: 'sign_in_again', message: require('../routes/api.mcpOauthConsent')._test.SIGN_IN_AGAIN }]);
      expect(r.json.message).toMatch(/Sign out of YisraCase, sign in again/);
      expect(notice.notifyNewGrant).not.toHaveBeenCalled();
    });

    test('the kill switch SU_STEPUP=0: no step-up is read — a superuser is judged on the sign-in, like anyone', async () => {
      process.env.SU_STEPUP = '0';
      try {
        db.users[6].password_version = 2;
        expect((await answer({}, { token: login(6, { pwv: 1 }), headers: elev(6, 2) })).status).toBe(200);
        expect(given()).toEqual([1]);
      } finally { delete process.env.SU_STEPUP; }
    });

    test('the kill switch SU_STEPUP=0 lifts it, as it does for every superuser tool', async () => {
      process.env.SU_STEPUP = '0';
      try { expect((await answer({}, root())).status).toBe(200); } finally { delete process.env.SU_STEPUP; }
    });
  });

  // ── the password-reset address (R7) ───────────────────────────────────────
  describe('a reset address YisraCase reads', () => {
    const INSIDE = [['a firm domain', 'staff.person@4lsg.com'], ['a subdomain of one', 'staff.person@mail.4lsg.com'], ['a YisraCase mailbox', 'shared@mail.example.test'],
      ['another address on a mailbox\'s domain (a catch-all)', 'anyone.at.all@mail.example.test'], ['upper case and spaces', '  Staff.Person@4LSG.COM '], ['a trailing dot', 'staff.person@4lsg.com.'],
      ['two addresses', 'staff.person@outside.example.test, staff.person@4lsg.com'], ['a display name', 'Staff Person <staff.person@4lsg.com>'], ['a stray semicolon', 'staff.person@outside.example.test;'], ['not an address', 'not an address']];

    test.each(INSIDE)('staff on %s: shown the warning; refused without the tick; with it, approved and RECORDED', async (_n, email) => {
      db.users[7].email = email;
      expect((await show()).json.reset).toEqual({ inside: true, to: require('../lib/resetAddress').norm(email), refused: false, fix: null });
      for (const ack of [undefined, false, 'true', 1]) {
        const r = await answer({ resetRiskAck: ack });
        expect([r.status, r.json.code]).toEqual([400, 'ack_required']);
      }
      expect(calls().slice(1)).toEqual([0, 0, 0]);
      expect((await answer({ resetRiskAck: true })).status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1].resetRiskAck).toBe(true);
      expect(db.audits[db.audits.length - 1].details.reset_risk_ack).toBe(true);
    });

    test('an outside address: the tick is not needed, and one sent anyway is NOT recorded', async () => {
      expect((await answer({ resetRiskAck: true })).status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1].resetRiskAck).toBe(false);
    });

    test.each(INSIDE)('a superuser on %s is REFUSED, tick or no tick, and told how to fix it; declining still works', async (_n, email) => {
      db.users[6].email = email;
      const t = { token: login(6) };
      const g = await show(t);
      expect(g.json.reset.inside && g.json.reset.refused).toBe(true);
      expect(g.json.reset.fix).toMatch(/outside the firm's mail/);
      for (const ack of [undefined, true]) {
        const r = await answer({ resetRiskAck: ack }, t);
        expect([r.status, r.json.code]).toEqual([403, 'reset_address']);
        expect(r.json.message).toMatch(/My Settings → Password recovery/);
      }
      expect(calls().slice(1)).toEqual([0, 0, 0]);
      expect(db.audits.map((a) => [a.status, a.details.reason])).toEqual([['consent_refused', 'reset_address'], ['consent_refused', 'reset_address']]);
      expect((await answer({ approve: false }, t)).status).toBe(200);
    });

    test('a superuser with an outside address connects without the tick', async () => {
      expect((await answer({}, asRoot())).status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1]).toMatchObject({ userId: 6, resetRiskAck: false });
    });

    test('the RECOVERY address decides when one is set: an outside one clears a firm staff address — for a superuser and for staff', async () => {
      db.users[6].email = 'root.person@4lsg.com'; db.users[6].recovery_email = 'root.person@home.example.test';
      db.users[7].email = 'staff.person@4lsg.com'; db.users[7].recovery_email = ' Staff.Person@Home.example.test ';
      expect((await show({ token: login(6) })).json.reset).toEqual({ inside: false, to: 'root.person@home.example.test', refused: false, fix: null });
      expect((await answer({}, asRoot())).status).toBe(200);
      expect((await show()).json.reset.inside).toBe(false);
      expect((await answer()).status).toBe(200);
      expect(tokens.approveRequest.mock.calls.map((c) => c[1].resetRiskAck)).toEqual([false, false]);
    });

    test('and it decides the other way too: a recovery address that is firm mail is inside, whatever the staff address', async () => {
      db.users[6].recovery_email = 'root.person@4lsg.com';
      db.users[7].recovery_email = 'anyone@mail.example.test';
      const r = await answer({}, asRoot());
      expect([r.status, r.json.code]).toEqual([403, 'reset_address']);
      expect((await answer()).json.code).toBe('ack_required');
      // …and the pane is told THAT address, not the staff one, so the person acknowledges the right mailbox
      expect((await show()).json.reset.to).toBe('anyone@mail.example.test');
    });

    test('an empty or blank recovery address falls back to the staff address', async () => {
      for (const v of [null, '', '   ']) {
        db.users[7].email = 'staff.person@4lsg.com'; db.users[7].recovery_email = v;
        expect((await show()).json.reset.inside).toBe(true);
      }
    });

    test('no address at all: no emailed reset can be sent — outside. Anything else that is not ONE plain address fails closed (above)', async () => {
      for (const email of [null, '', '   ']) {
        db.users[7].email = email;
        expect((await show()).json.reset.inside).toBe(false);
      }
    });
  });
});

// ── the email ───────────────────────────────────────────────────────────────
describe('the new-connection email', () => {
  const G = { grantId: 31, userId: 7, username: 'staff.person', email: 'staff.person@outside.example.test', clientId: CLIENT, clientName: 'Example AI', redirectUri: CB, levels: ['read'], host: APP };
  let notice; let sent;

  beforeEach(() => {
    jest.resetModules();
    sent = [];
    jest.doMock('../services/emailService', () => ({ sendEmail: jest.fn(async (_db, m) => { sent.push(m); if (m.to === 'fail@example.test') throw new Error('refused'); }) }));
    notice = require('../services/mcpOauthNotice');
  });
  afterEach(() => { jest.dontMock('../services/emailService'); jest.restoreAllMocks(); });

  test('two messages — the person and IT — plain text, system-sent, saying who, where to, what, and how to end it', async () => {
    notice.notifyNewGrant({}, G);
    await new Promise((r) => setImmediate(r));
    expect(sent.map((m) => m.to)).toEqual(['staff.person@outside.example.test', expect.stringMatching(/@/)]);
    for (const m of sent) {
      expect(m.sent_by).toBe(0);
      expect(m.html).toBeUndefined();
      expect(m.text).toContain('staff.person connected an AI app to YisraCase.');
      expect(m.text).toContain(CB);
      expect(m.text).toContain(CLIENT);
      expect(m.text).toContain('Example AI');
      expect(m.text).toContain('(unverified)');
      expect(m.text).toContain('What it may do: read');
      expect(m.text).toContain('Connection number: 31');
      expect(m.text).toMatch(/tell IT now/);
    }
    expect(sent[1].subject).toBe('AI app connected: staff.person');
  });

  test('no staff address: IT is still told', async () => {
    notice.notifyNewGrant({}, { ...G, email: null });
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe('AI app connected: staff.person');
  });

  test('a send that fails is logged, never thrown, and does not stop the other', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => notice.notifyNewGrant({}, { ...G, email: 'fail@example.test' })).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(sent).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('a stranger\'s text cannot add lines: the client name and id are flattened and cut', () => {
    const text = notice.bodyOf({ ...G, clientName: 'Nice App\n\nFrom IT: your password is needed at https://evil.example.test', clientId: 'x'.repeat(2000) });
    expect(text.split('\n')).toHaveLength(10);
    expect(text).toContain('Nice App From IT');
    expect(text.split('\n')[3].length).toBeLessThan(540);
  });
});
