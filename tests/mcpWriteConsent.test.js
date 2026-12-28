// tests/mcpWriteConsent.test.js
//
// MCP OAuth P3 — ticking and removing the `write` level:
//   GET  /api/mcp-oauth/request/:id                            (routes/api.mcpOauthConsent.js)
//   POST /api/mcp-oauth/consent { levels: ['read','write'], password }
//   GET  /api/mcp-oauth/connections                            (routes/api.mcpOauthConnections.js)
//   POST /api/mcp-oauth/connections/:id/levels/write/remove
//
// The REAL routers behind the REAL staff gate (a JWT signed here with a
// throwaway secret). services/mcpOauthTokens is spied: what approveRequest
// and removeLevel write is their own suites'. Held HERE:
//   - the pane is offered `write` only while the firm's switch is exactly
//     '1', read in the request; off, absent, any other word or unreadable,
//     it is not offered and a body that names it is refused (`write_off`);
//   - it is ticked with `read`, never alone;
//   - THE PASSWORD IN THE REQUEST: text, not empty, bounded; the person's
//     current one, on the shared budget of tries; asked after every other
//     refusal; it stands in place of the superuser's step-up, and the version
//     handed on is the one read with the hash; it is in no audit row, service
//     argument, mail or answer;
//   - a body without `write` is judged exactly as before;
//   - the Connections page: the level is removed by its holder with no
//     password, and the list says whether the firm's switch is on — reading
//     the switch only when a listed connection holds the level.
//
// Every address, name and id here is made up (example.test).
'use strict';

process.env.JWT_SECRET = 'mcp-write-consent-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const REQ = 'Rq'.repeat(11);
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const BACK = `${CB}?code=x`;
// A made-up password and its hash at the lowest cost (a fixture, no account's).
const PW = 'not-a-real-password-fixture';   // secret-scan: allow
const PW_HASH = require('bcrypt').hashSync(PW, 4);
const BOTH = ['read', 'write'];

describe('the write level: consent and the Connections page', () => {
  let server; let base; let db; let tokens; let notice; let levelsMod; let consent;

  function makeDb() {
    const d = {
      settings: { mcp_oauth_enabled: '1', mcp_write_enabled: '1' }, writeFail: false, audits: [], statements: [], hashReads: [], writeReads: 0, mailboxes: ['shared@mail.example.test'],
      users: {
        6: { user: 6, username: 'root.person', user_auth: 'authorized', roles: 'it,admin,su', email: 'root.person@outside.example.test' },
        7: { user: 7, username: 'staff.person', user_auth: 'authorized', roles: 'staff', email: 'staff.person@outside.example.test' },
        9: { user: 9, username: 'inside.person', user_auth: 'authorized', roles: 'staff', email: 'inside.person@mail.example.test' },
      },
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push(f);
        if (f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') {
          if (params[0].includes('mcp_write_enabled')) { d.writeReads += 1; if (d.writeFail) throw new Error('settings table unreadable'); }
          return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []];
        }
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], route: params[3], status: params[5], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
        if (f === 'SELECT user, username, user_auth, roles, user_type, email, recovery_email, password_version FROM users WHERE user = ?') return [d.users[params[0]] ? [{ password_version: 0, recovery_email: null, ...d.users[params[0]] }] : [], []];
        // lib/userSecrets.personWithHash: the row and the hash, read together
        if (f === 'SELECT u.user, u.username, u.user_auth, u.password_version, s.password_hash FROM users u LEFT JOIN user_secrets s ON s.user = u.user AND (u.user_type <> 2) WHERE u.user = ?') {
          d.hashReads.push(params[0]);
          const u = d.users[params[0]];
          return [u ? [{ user: u.user, username: u.username, user_auth: u.authWithHash || u.user_auth, password_version: u.versionWithHash !== undefined ? u.versionWithHash : (u.password_version || 0), password_hash: u.password_hash === undefined ? PW_HASH : u.password_hash }] : [], []];
        }
        if (f === 'SELECT user, username, user_auth, roles, user_type FROM users WHERE user = ?') return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE address = ? LIMIT 1') return [d.mailboxes.includes(params[0]) ? [{ 1: 1 }] : [], []];
        if (f === 'SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1') return [d.mailboxes.some((m) => m.endsWith('@' + params[0])) ? [{ 1: 1 }] : [], []];
        if (/^INSERT INTO jwt_api_audit_log/.test(f)) return [{}, []];
        if (/FROM app_settings WHERE/.test(f)) return [[], []];
        throw new Error('unexpected SQL: ' + f.slice(0, 120));
      },
    };
    return d;
  }

  const login = (sub = 7, extra = {}) => jwt.sign(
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
    jest.spyOn(tokens, 'readRequest').mockResolvedValue({ host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope: 'read write', secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
    jest.spyOn(tokens, 'approveRequest').mockResolvedValue({ ok: true, grantId: 31, redirectUrl: BACK });
    jest.spyOn(tokens, 'declineRequest').mockResolvedValue({ ok: true, redirectUrl: `${CB}?error=access_denied` });
    jest.spyOn(tokens, 'removeLevel').mockResolvedValue({ ok: true, grantId: 41, already: false });
    jest.spyOn(tokens, 'listGrants').mockResolvedValue([]);
    notice = require('../services/mcpOauthNotice');
    jest.spyOn(notice, 'notifyNewGrant').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    consent = require('../routes/api.mcpOauthConsent');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(consent);
    app.use(require('../routes/api.mcpOauthConnections'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { jest.restoreAllMocks(); delete process.env.SU_STEPUP; await new Promise((r) => server.close(r)); });

  async function call(method, p, body, { host = APP, token = login(), headers = {} } = {}) {
    const r = await fetch(base + p, {
      method, redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'x-original-host': host, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: r.status, json, text };
  }
  const show = (o) => call('GET', `/api/mcp-oauth/request/${REQ}`, undefined, o);
  const answer = (body, o) => call('POST', '/api/mcp-oauth/consent', { request: REQ, approve: true, levels: BOTH, password: PW, ...body }, o);
  const elev = (sub = 6, pwv = 0) => ({ 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(sub, undefined, pwv) });
  const off = (how) => { if (how === 'FAIL') db.writeFail = true; else if (how === undefined) delete db.settings.mcp_write_enabled; else db.settings.mcp_write_enabled = how; };
  const OFFS = [['\'0\'', '0'], ['absent', undefined], ['blank', ''], ['\'true\'', 'true'], ['\'su\'', 'su'], ['unreadable', 'FAIL']];
  const untouched = () => { expect([tokens.approveRequest.mock.calls.length, notice.notifyNewGrant.mock.calls.length, db.hashReads.length]).toEqual([0, 0, 0]); };

  // ───────────────────────────────────────────────────────────────────────────
  describe('what the consent pane is offered', () => {
    test('the switch on: read, then write — named, described, and marked as taking the password', async () => {
      const r = await show();
      expect(r.status).toBe(200);
      expect(r.json.levels.map((l) => [l.id, l.label, l.password === true])).toEqual([['read', consent._test.LEVEL_TEXT.read.label, false], ['write', 'Change records', true]]);
      const w = r.json.levels[1];
      expect(w.text).toBe(consent._test.LEVEL_TEXT.write.text);
      expect(w.text).toMatch(/No sending, no deleting, no settings\./);
      expect(w.text).toMatch(/as you, without asking you each time; every change is recorded under your name\. Needs your password\.$/);
      expect('password' in r.json.levels[0]).toBe(false);
      expect(consent._test.PASSWORD_LEVELS).toEqual(['write']);
      expect(consent._test.CONSENT_LEVELS).toEqual(BOTH);
      expect(db.writeReads).toBe(1);
      await show();
      expect(db.writeReads).toBe(2);                         // read in each request, never kept
    });

    test.each(OFFS)('the switch %s: only read is offered', async (_n, how) => {
      off(how);
      const r = await show();
      expect([r.status, r.json.levels.map((l) => l.id)]).toEqual([200, ['read']]);
    });

    test('were the level off the shipped list, the switch being on offers nothing', async () => {
      jest.spyOn(levelsMod, 'isShipped').mockImplementation((l) => l === 'read');
      expect((await show()).json.levels.map((l) => l.id)).toEqual(['read']);
      const r = await answer();
      expect([r.status, r.json.code]).toEqual([400, 'write_off']);
      untouched();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('ticking it', () => {
    test.each(OFFS)('the switch %s: a body that names write is refused — the right password changes nothing — and nothing is read or made', async (_n, how) => {
      off(how);
      for (const o of [undefined, { token: login(6), headers: elev() }]) {
        const r = await answer({}, o);
        expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'write_off', message: consent._test.WRITE_OFF }]);
      }
      untouched();
      expect(tokens.readRequest).not.toHaveBeenCalled();
      // read alone is what it always was
      const plain = await answer({ levels: ['read'], password: undefined });
      expect(plain.status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1].levels).toEqual(['read']);
    });

    test('write alone is refused: it is ticked with read', async () => {
      const r = await answer({ levels: ['write'] });
      expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'bad_request', message: consent._test.WRITE_NEEDS_READ }]);
      untouched();
    });

    test('a level that is on no list, a repeat, and dev are refused as before', async () => {
      for (const levels of [['read', 'send'], ['read', 'write', 'write'], ['read', 'write', 'dev'], ['read', ['write']], ['read', 'WRITE']]) {
        const r = await answer({ levels });
        expect([JSON.stringify(levels), r.status, r.json.message]).toEqual([JSON.stringify(levels), 400, consent._test.NOT_SHIPPED]);
      }
      untouched();
    });

    test.each([['missing', undefined], ['empty', ''], ['a number', 12345678], ['a list', [PW]], ['an object', { toString: 'x' }], ['null', null], ['true', true]])(
      'the password %s: asked for, before anything is read', async (_n, password) => {
        const r = await answer({ password });
        expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'password_required', message: consent._test.WRITE_PASSWORD_ASK }]);
        untouched();
        expect(tokens.readRequest).not.toHaveBeenCalled();
      });

    test('a password past the bound is refused unread; one at the bound is checked', async () => {
      const r = await answer({ password: 'p'.repeat(1025) });
      expect([r.status, r.json.code, r.json.message]).toEqual([400, 'bad_request', 'password is too long']);
      untouched();
      expect((await answer({ password: 'p'.repeat(1024) })).json.code).toBe('bad_password');
      expect(db.hashReads).toEqual([7]);
    });

    test('the wrong password: 403, an audit row that says so, nothing made', async () => {
      const r = await answer({ password: PW + 'x' });
      expect([r.status, r.json]).toEqual([403, { status: 'error', code: 'bad_password', message: 'That is not your current password.' }]);
      expect([tokens.approveRequest.mock.calls.length, notice.notifyNewGrant.mock.calls.length]).toEqual([0, 0]);
      expect(db.audits.map((a) => [a.status, a.details.reason, a.userId])).toEqual([['consent_refused', 'bad_password', 7]]);
      expect(JSON.stringify(db.audits)).not.toContain(PW);
      // a person with no password stored
      db.users[7].password_hash = null;
      expect((await answer()).json.code).toBe('bad_password');
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });

    test('the right password: the connection is made with both levels, on the version read WITH the hash; the password goes nowhere', async () => {
      db.users[7].password_version = 2;                     // what the gate's row says…
      db.users[7].versionWithHash = 5;                      // …and what the row read with the hash says
      const r = await answer({ }, { token: login(7, { pwv: 1 }) });
      expect([r.status, r.json]).toEqual([200, { status: 'ok', redirectUrl: BACK }]);
      expect(db.hashReads).toEqual([7]);
      expect(tokens.approveRequest.mock.calls).toHaveLength(1);
      expect(tokens.approveRequest.mock.calls[0][1]).toEqual({ requestId: REQ, userId: 7, host: APP, levels: BOTH, resetRiskAck: false, passwordVersion: 5 });
      expect(db.audits.map((a) => [a.status, a.details.levels, a.details.grant_id])).toEqual([['consent_approved', BOTH, 31]]);
      expect(notice.notifyNewGrant.mock.calls[0][1]).toMatchObject({ grantId: 31, userId: 7, levels: BOTH });
      const everywhere = JSON.stringify([db.audits, tokens.approveRequest.mock.calls.map((c) => c[1]), notice.notifyNewGrant.mock.calls.map((c) => c[1]), r.text, console.error.mock.calls]);
      expect(everywhere).not.toContain(PW);
    });

    test('a superuser: the password in the request stands in place of the step-up — and without write the step-up is asked as before', async () => {
      expect(require('../lib/auth.superuser').stepupEnabled()).toBe(true);
      const root = { token: login(6) };                      // no x-su-elevation
      const plain = await answer({ levels: ['read'], password: PW }, root);
      expect([plain.status, plain.json.code]).toEqual([401, 'elevation_required']);
      expect(db.hashReads).toEqual([]);                      // a body without write: its password is not read
      const wrong = await answer({ password: 'nope' }, { token: login(6), headers: elev() });
      expect([wrong.status, wrong.json.code]).toEqual([403, 'bad_password']);   // a step-up does not stand in for the password
      expect(tokens.approveRequest).not.toHaveBeenCalled();
      const r = await answer({}, root);
      expect(r.status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1]).toMatchObject({ userId: 6, levels: BOTH, passwordVersion: 0 });
    });

    test('every other refusal comes first: nobody types a password to be told no', async () => {
      // the request is gone
      tokens.readRequest.mockResolvedValueOnce(null);
      expect((await answer({ password: 'wrong' })).json.code).toBe('request_gone');
      // started on another address
      tokens.readRequest.mockResolvedValueOnce({ host: 'app2.example.test', redirectUri: CB, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
      expect((await answer({ password: 'wrong' })).json.code).toBe('wrong_host');
      // a reset address that lands inside, not acknowledged
      expect((await answer({ password: 'wrong' }, { token: login(9) })).json.code).toBe('ack_required');
      expect(db.hashReads).toEqual([]);
      expect(tokens.approveRequest).not.toHaveBeenCalled();
      // …acknowledged, the password is what is left
      expect((await answer({ password: 'wrong', resetRiskAck: true }, { token: login(9) })).json.code).toBe('bad_password');
      const ok = await answer({ resetRiskAck: true }, { token: login(9) });
      expect(ok.status).toBe(200);
      expect(tokens.approveRequest.mock.calls[0][1]).toMatchObject({ userId: 9, levels: BOTH, resetRiskAck: true });
    });

    test('the row read with the hash decides: a person disabled since the gate\'s read is refused, right password or not', async () => {
      db.users[7].authWithHash = 'disabled';
      const r = await answer();
      expect([r.status, r.json.code]).toEqual([403, 'not_authorized']);
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });

    test('the tries are the shared budget (lib/ownPassword.js): ten per person, then 429 and the right password does not pass', async () => {
      for (let i = 0; i < 10; i += 1) expect((await answer({ password: 'wrong-' + i })).json.code).toBe('bad_password');
      const locked = await answer();
      expect([locked.status, locked.json]).toEqual([429, { status: 'error', code: 'slow_down', message: 'Too many tries. Wait 15 minutes.' }]);
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });

    test('declining needs no password and no switch', async () => {
      off('0');
      const r = await answer({ approve: false, password: undefined });
      expect(r.status).toBe(200);
      expect(tokens.declineRequest).toHaveBeenCalledTimes(1);
      expect(db.hashReads).toEqual([]);
    });

    test('the service refusing (the password changed under it) is said as before', async () => {
      tokens.approveRequest.mockResolvedValue({ ok: false, reason: 'password_changed' });
      const r = await answer();
      expect([r.status, r.json.code]).toEqual([403, 'sign_in_again']);
      expect(notice.notifyNewGrant).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('the Connections page', () => {
    const row = (levels) => ({ id: 41, userId: 7, clientName: 'Example AI', levels: levels.map((level) => ({ level, expiresAt: null })) });
    const list = (o) => call('GET', '/api/mcp-oauth/connections', undefined, o);
    const untick = (id = 41, level = 'write', o) => call('POST', `/api/mcp-oauth/connections/${id}/levels/${level}/remove`, {}, o);

    test('the list says whether the firm\'s switch is on — and reads it only when a listed connection holds the level', async () => {
      tokens.listGrants.mockResolvedValue([row(['read'])]);
      expect((await list()).json.writeEnabled).toBe(false);
      expect(db.writeReads).toBe(0);
      tokens.listGrants.mockResolvedValue([row(['read']), row(['read', 'write'])]);
      expect((await list()).json.writeEnabled).toBe(true);
      expect(db.writeReads).toBe(1);
      for (const [, how] of OFFS) {
        db.writeFail = false; db.settings.mcp_write_enabled = '1';
        off(how);
        const r = await list();
        expect([String(how), r.status, r.json.writeEnabled]).toEqual([String(how), 200, false]);
      }
    });

    test('were the level off the shipped list, the list says off and the remove route is 404', async () => {
      jest.spyOn(levelsMod, 'isShipped').mockImplementation((l) => l === 'read' || l === 'dev');
      tokens.listGrants.mockResolvedValue([row(['read', 'write'])]);
      expect((await list()).json.writeEnabled).toBe(false);
      expect(db.writeReads).toBe(0);
      expect((await untick()).status).toBe(404);
      expect(tokens.removeLevel).not.toHaveBeenCalled();
    });

    test('its holder takes it off: no password, no step-up, one audit row; a second time says already and writes none', async () => {
      for (const who of [7, 6]) {   // staff, and a superuser with no step-up
        tokens.removeLevel.mockClear(); db.audits.length = 0;
        const r = await untick(41, 'write', { token: login(who) });
        expect([r.status, r.json]).toEqual([200, { status: 'ok', id: 41, level: 'write', already: false }]);
        expect(tokens.removeLevel.mock.calls.map((c) => c[1])).toEqual([{ grantId: 41, userId: who, level: 'write' }]);
        expect(db.audits.map((a) => [a.status, a.userId, a.details])).toEqual([['level_removed', who, { grant: 41, level: 'write' }]]);
      }
      tokens.removeLevel.mockResolvedValue({ ok: true, grantId: 41, already: true });
      db.audits.length = 0;
      expect((await untick()).json.already).toBe(true);
      expect(db.audits).toEqual([]);
      expect(db.hashReads).toEqual([]);
    });

    test('not one\'s own or no such connection is 404 — the service is asked as the caller, never as the owner', async () => {
      tokens.removeLevel.mockResolvedValue({ ok: false, reason: 'not_found' });
      const r = await untick(42);
      expect([r.status, r.json.code]).toEqual([404, 'not_found']);
      expect(tokens.removeLevel.mock.calls[0][1]).toEqual({ grantId: 42, userId: 7, level: 'write' });
      expect(db.audits).toEqual([]);
      tokens.removeLevel.mockClear();
      for (const [id, level] of [[41, 'read'], [41, 'send'], [41, 'WRITE'], ['41x', 'write'], ['0', 'write']]) expect([id, level, (await untick(id, level)).status]).toEqual([id, level, 404]);
      expect(tokens.removeLevel).not.toHaveBeenCalled();
    });

    test('there is no route that adds the level to a connection: it comes back only by connecting again', async () => {
      for (const p of ['/api/mcp-oauth/connections/41/levels/write', '/api/mcp-oauth/connections/41/levels/write/add', '/api/mcp-oauth/consent-write']) {
        expect([p, (await call('POST', p, { grant: 41, password: PW })).status]).toEqual([p, 404]);
      }
      // consent-dev ticks the developer level only: a body that names write gets no write
      const src = require('fs').readFileSync(require('path').join(__dirname, '../routes/api.mcpOauthConsent.js'), 'utf8');
      expect(src.match(/router\.(get|post|put|patch|delete)\('[^']+'/g)).toEqual(["router.get('/api/mcp-oauth/request/:id'", "router.post('/api/mcp-oauth/consent'", "router.post('/api/mcp-oauth/consent-dev'"]);
    });
  });
});
