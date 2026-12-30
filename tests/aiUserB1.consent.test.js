// tests/aiUserB1.consent.test.js
//
// AI user B1 — the consent routes (routes/api.mcpOauthConsent.js) when the
// connection is to act as an AI user (ref/MCP_OAUTH_DESIGN.md §14.11), over
// HTTP with a scripted database. services/mcpOauthTokens.approveRequest is a
// spy here: what the route hands it is the subject; what it does with it is
// tests/aiUserB1.tokens.test.js and tests/aiUserB1.mysql.test.js.
//
//   - the pane is told of the AI users only when the person, re-read from the
//     users row, is a superuser and an active AI user exists; anyone else's
//     answer has no such key and no statement asks for the AI users;
//   - `actAs` is TEXT before it is anything else: digits only, 1–127. An
//     array, a number, padded or signed text is refused with the ONE sentence,
//     before the request is read and before the service is called;
//   - a person who is not a superuser by the row and sends a good value gets
//     the same sentence; a token that claims su is not believed;
//   - a good one reaches the service as a NUMBER, with the approver's own
//     password proof, and the reset-address rule is not asked;
//   - a body without the key is handed on exactly as before: no `actAs`;
//   - every refusal of the service about the AI user is that same sentence;
//     a schema without the column is a 409 that says so;
//   - the audit row and the notice name the AI user.
//
// Only `//` comments in this file.
'use strict';

process.env.JWT_SECRET = 'ai-user-b1-consent-test-secret';   // secret-scan: allow — a made-up test value

jest.setTimeout(20000);

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const REQ = 'Rq'.repeat(11);
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const BACK = `${CB}?code=ycoc_not_a_real_code&state=st-1&iss=https%3A%2F%2F${APP}`;
const SHOWN = { host: APP, redirectUri: CB, resource: `https://${APP}/mcp`, scope: 'read', secondsLeft: 540, clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] };
const AI_ROWS = [{ user: 9, user_name: 'Helper Bot', user_type: 2, ai_as_staff: 1 }, { user: 10, user_name: 'Quiet Bot', user_type: 2, ai_as_staff: 0 }];
const AI_LIST_SQL = "SELECT user, user_name, user_type, ai_as_staff FROM users WHERE user_auth LIKE 'authorized%' AND ";

describe('the consent routes, for a connection that acts as an AI user', () => {
  let server; let base; let db; let tokens; let notice; let AI_REFUSED;

  function makeDb() {
    const d = {
      settings: { mcp_oauth_enabled: '1' }, audits: [], statements: [], mailboxes: ['shared@mail.example.test'], aiUsers: AI_ROWS,
      users: {
        6: { user: 6, username: 'root.person', user_auth: 'authorized', roles: 'it,admin,su', user_type: 1, email: 'root.person@outside.example.test' },
        7: { user: 7, username: 'staff.person', user_auth: 'authorized', roles: 'staff,admin,it,attorney', user_type: 1, email: 'staff.person@outside.example.test' },
        9: { user: 9, username: 'ai-1', user_auth: 'authorized', roles: 'staff,su', user_type: 2, email: null },
      },
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push(f);
        if (f === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') return [d.settings[params[0]] != null ? [{ value: d.settings[params[0]] }] : [], []];   // filingOn (AI user B2)
        if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []];
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ userId: params[1], status: params[5], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
        if (f === 'SELECT user, username, user_auth, roles, user_type, email, recovery_email, password_version FROM users WHERE user = ?') return [d.users[params[0]] ? [{ password_version: 0, ...d.users[params[0]] }] : [], []];
        if (f.startsWith(AI_LIST_SQL)) return [d.aiUsers, []];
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
    require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: 'www.example.test', is_primary: 1 }, { id: 3, hostname: APP, role: 'app' }] });
    tokens = require('../services/mcpOauthTokens');
    jest.spyOn(tokens, 'readRequest').mockResolvedValue({ ...SHOWN });
    jest.spyOn(tokens, 'approveRequest').mockResolvedValue({ ok: true, grantId: 31, actsAs: { id: 9, name: 'Helper Bot' }, redirectUrl: BACK });
    jest.spyOn(tokens, 'declineRequest').mockResolvedValue({ ok: true, redirectUrl: `${CB}?error=access_denied&state=st-1` });
    notice = require('../services/mcpOauthNotice');
    jest.spyOn(notice, 'notifyNewGrant').mockImplementation(() => {});
    const route = require('../routes/api.mcpOauthConsent');
    AI_REFUSED = route._test.AI_REFUSED;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(route);
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

  async function call(method, p, body, { token = login(), headers = {} } = {}) {
    const r = await fetch(base + p, {
      method, redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'x-original-host': APP, 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { json = null; }
    return { status: r.status, json, text };
  }
  const elev = (sub = 6, pwv) => ({ 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(sub, undefined, pwv) });
  const show = (o) => call('GET', `/api/mcp-oauth/request/${REQ}`, undefined, o);
  const answer = (body, o = { token: login(6), headers: elev(6) }) => call('POST', '/api/mcp-oauth/consent', { request: REQ, approve: true, levels: ['read'], ...body }, o);

  // ── what the pane is shown ────────────────────────────────────────────────
  describe('GET /api/mcp-oauth/request/:id', () => {
    test('a superuser, with active AI users: the list by name with the switch, and what each level means for an AI user', async () => {
      const r = await show({ token: login(6) });
      expect(r.status).toBe(200);
      expect(r.json.actAs.aiUsers).toEqual([{ id: 9, name: 'Helper Bot', asStaff: true }, { id: 10, name: 'Quiet Bot', asStaff: false }]);
      expect(r.json.actAs.levels.map((l) => [l.id, l.label])).toEqual([['read', 'Look things up']]);
      expect(r.json.actAs.levels[0].text).toContain('It sees what the AI user is allowed to see, not what you can see.');
      // the person's own levels are untouched beside it
      expect(r.json.levels[0].text).toContain('It sees what you can see.');
      expect(db.statements.filter((s) => s.startsWith(AI_LIST_SQL))).toHaveLength(1);
    });

    test('with the write level on, it is offered for the AI user too, with the password mark — and never dev', async () => {
      db.settings.mcp_write_enabled = '1';
      const r = await show({ token: login(6) });
      expect(r.json.actAs.levels.map((l) => [l.id, l.password === true])).toEqual([['read', false], ['write', true]]);
      expect(r.json.actAs.levels[1].text).toContain('It does this as the AI user');
      const { AI_LEVEL_TEXT } = require('../routes/api.mcpOauthConsent')._test;
      expect(Object.keys(AI_LEVEL_TEXT)).toEqual([...tokens.AI_LEVELS]);
    });

    test('filing code (AI user B2): while the firm has it on, the AI choice\'s `read` text ends by saying whom filed code opens for; off, unreadable or any other value, it does not — and the person\'s own text is its own', async () => {
      const { AI_LEVEL_TEXT, AI_READ_FILING, READ_FILING } = require('../routes/api.mcpOauthConsent')._test;
      expect(AI_READ_FILING).toBe(' It can also file a piece of code: nothing runs when it does. An AI user cannot open it, so that code opens in YisraCase for you, and for everyone on your own list of people who may open code your AI connections file. Whoever opens it reads it and runs it or not, under their own login, with their own access.');
      db.settings.mcp_write_enabled = '1';
      for (const [value, on] of [['1', true], ['0', false], [undefined, false], ['true', false], ['yes', false]]) {
        if (value === undefined) delete db.settings.mcp_snippets_enabled; else db.settings.mcp_snippets_enabled = value;
        const r = await show({ token: login(6) });
        expect([value, r.status, r.json.actAs.levels[0].text]).toEqual([value, 200, AI_LEVEL_TEXT.read.text + (on ? AI_READ_FILING : '')]);
        expect([value, r.json.actAs.levels[1].text]).toEqual([value, AI_LEVEL_TEXT.write.text]);                     // `read` only
        expect([value, r.json.levels[0].text.endsWith(READ_FILING), r.json.levels[0].text.includes('An AI user cannot open it')]).toEqual([value, on, false]);
      }
    });

    test('message drafts (D2): while the firm has them on, the person\'s own `read` text ends by saying the app can prepare a draft they send themselves; off, unreadable or any other value, it does not — and the AI user\'s text never says it', async () => {
      const { LEVEL_TEXT, AI_LEVEL_TEXT, READ_DRAFTS, READ_FILING } = require('../routes/api.mcpOauthConsent')._test;
      expect(READ_DRAFTS).toBe(' It can also prepare a draft of one email or one text for you: nothing is sent when it does. You open the draft in YisraCase, read it, change it if you wish, and send it yourself or not.');
      expect(LEVEL_TEXT.read.text).not.toMatch(/draft/i);
      db.settings.mcp_write_enabled = '1';
      for (const [value, on] of [['1', true], ['0', false], [undefined, false], ['true', false], ['yes', false], [' 1', false]]) {
        if (value === undefined) delete db.settings.mcp_drafts_enabled; else db.settings.mcp_drafts_enabled = value;
        const r = await show({ token: login(6) });
        expect([value, r.status, r.json.levels[0].text]).toEqual([value, 200, LEVEL_TEXT.read.text + (on ? READ_DRAFTS : '')]);
        expect([value, r.json.levels[1].text]).toEqual([value, LEVEL_TEXT.write.text]);                               // `read` only
        expect([value, r.json.actAs.levels.map((l) => l.text)]).toEqual([value, [AI_LEVEL_TEXT.read.text, AI_LEVEL_TEXT.write.text]]);   // an AI user's connection files no draft
      }
      // beside filed code: each sentence by its own switch, code first
      db.settings.mcp_drafts_enabled = '1'; db.settings.mcp_snippets_enabled = '1';
      expect((await show({ token: login(6) })).json.levels[0].text).toBe(LEVEL_TEXT.read.text + READ_FILING + READ_DRAFTS);
      // a setting that cannot be read is off
      const real = db.query;
      db.query = async (sql, params) => { if (/FROM app_settings WHERE `key` = \? LIMIT 1/.test(String(sql)) && params[0] === 'mcp_drafts_enabled') throw new Error('down'); return real(sql, params); };
      db.settings.mcp_snippets_enabled = '0';
      expect((await show({ token: login(6) })).json.levels[0].text).toBe(LEVEL_TEXT.read.text);
    });

    test('anyone who is not a superuser by the ROW: no such key, and the AI users are not even asked for — whatever the token claims', async () => {
      for (const token of [login(7), login(7, { roles: ['staff', 'su'] })]) {
        db.statements.length = 0;
        const r = await show({ token });
        expect([r.status, 'actAs' in r.json]).toEqual([200, false]);
        expect(db.statements.filter((s) => s.startsWith(AI_LIST_SQL))).toEqual([]);
      }
    });

    test('a superuser and no active AI user: no such key — the pane is the one a person has always seen', async () => {
      const withAi = await show({ token: login(6) });
      db.aiUsers = [];
      const none = await show({ token: login(6) });
      expect('actAs' in none.json).toBe(false);
      const { actAs, ...rest } = withAi.json;
      expect(actAs).toBeDefined();
      expect(none.json).toEqual(rest);
    });
  });

  // ── the answer ────────────────────────────────────────────────────────────
  describe('POST /api/mcp-oauth/consent', () => {
    test('TEXT first: an array, a number, padded, signed, spaced, too large → the one sentence; the request is not read, the service not called', async () => {
      for (const actAs of [[9], ['9'], [0], 9, 0, 1.5, true, false, null, {}, { id: 9 }, '', ' ', '9 ', ' 9', '09', '+9', '-9', '9.0', '9e0', '0x9', '0', '128', '999', '1000', '१', 'ai-1', 'Helper Bot']) {
        const r = await answer({ actAs });
        expect([JSON.stringify(actAs), r.status, r.json]).toEqual([JSON.stringify(actAs), 403, { status: 'error', code: 'ai_user_refused', message: AI_REFUSED }]);
      }
      expect(tokens.approveRequest).not.toHaveBeenCalled();
      expect(tokens.readRequest).not.toHaveBeenCalled();
      expect(notice.notifyNewGrant).not.toHaveBeenCalled();
      expect([...new Set(db.audits.map((a) => `${a.status}/${a.details.reason}`))]).toEqual(['consent_refused/ai_user_shape']);
      expect(AI_REFUSED).toBe('This app cannot be connected as that AI user. Reload the page and choose again, or connect it as yourself.');
    });

    test('the largest and smallest numbers that are an id pass the shape: "1" and "127"', async () => {
      for (const actAs of ['1', '127', '9']) {
        tokens.approveRequest.mockClear();
        expect((await answer({ actAs })).status).toBe(200);
        expect(tokens.approveRequest.mock.calls[0][1].actAs).toBe(Number(actAs));
      }
    });

    test('a person who is not a superuser by the row sends a good value: the same sentence, the service not called — step-up or not, whatever the token claims', async () => {
      for (const o of [{ token: login(7) }, { token: login(7), headers: elev(7) }, { token: login(7, { roles: ['staff', 'su'] }), headers: elev(7) }]) {
        const r = await answer({ actAs: '9' }, o);
        expect([r.status, r.json]).toEqual([403, { status: 'error', code: 'ai_user_refused', message: AI_REFUSED }]);
      }
      expect(tokens.approveRequest).not.toHaveBeenCalled();
      expect(db.audits.map((a) => `${a.status}/${a.details.reason}`)).toEqual(Array(3).fill('consent_refused/ai_user_not_superuser'));
      // an AI user's own token, were there one, is no superuser either (roles on its row or not)
      const ai = await answer({ actAs: '10' }, { token: login(9, { user_type: 2, roles: ['staff', 'su'] }), headers: elev(9) });
      expect([ai.status, ai.json.code]).toEqual([403, 'ai_user_refused']);
    });

    test('a superuser with the step-up: the service gets the AI user as a NUMBER, the approver as the user, their password proof — and the reset rule is not asked', async () => {
      db.users[6].email = 'shared@mail.example.test';                  // a reset address YisraCase reads: refuses the superuser's OWN connection
      const own = await answer({});
      expect([own.status, own.json.code]).toEqual([403, 'reset_address']);
      db.statements.length = 0;
      const r = await answer({ actAs: '9' });
      expect([r.status, r.json]).toEqual([200, { status: 'ok', redirectUrl: BACK }]);
      expect(tokens.approveRequest).toHaveBeenCalledTimes(1);
      expect(tokens.approveRequest.mock.calls[0][1]).toEqual({ requestId: REQ, userId: 6, host: APP, levels: ['read'], resetRiskAck: false, passwordVersion: 0, actAs: 9 });
      expect(db.statements.filter((s) => /FROM mailboxes/.test(s))).toEqual([]);
      const approved = db.audits.filter((a) => a.status === 'consent_approved');
      expect(approved.map((a) => [a.userId, a.details.acts_as_ai_user, a.details.grant_id, a.details.reset_risk_ack])).toEqual([[6, 9, 31, false]]);
      expect(notice.notifyNewGrant.mock.calls[0][1]).toEqual(expect.objectContaining({ grantId: 31, userId: 6, username: 'root.person', actsAs: { id: 9, name: 'Helper Bot' } }));
    });

    test('without the step-up a superuser is asked for the password and nothing is made; a stale one the same', async () => {
      for (const headers of [{}, elev(7), elev(6, 3)]) {
        const r = await answer({ actAs: '9' }, { token: login(6), headers });
        expect([r.status, r.json.code]).toEqual([401, 'elevation_required']);
      }
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });

    test('a body WITHOUT the key is handed on exactly as before: no actAs, no acts_as_ai_user, the notice has no actsAs', async () => {
      tokens.approveRequest.mockResolvedValue({ ok: true, grantId: 31, redirectUrl: BACK });
      expect((await answer({})).status).toBe(200);
      expect((await answer({}, { token: login(7) })).status).toBe(200);
      expect(tokens.approveRequest.mock.calls.map((c) => c[1])).toEqual([
        { requestId: REQ, userId: 6, host: APP, levels: ['read'], resetRiskAck: false, passwordVersion: 0 },
        { requestId: REQ, userId: 7, host: APP, levels: ['read'], resetRiskAck: false, passwordVersion: 0 },
      ]);
      for (const c of tokens.approveRequest.mock.calls) expect('actAs' in c[1]).toBe(false);
      expect(db.audits.filter((a) => a.status === 'consent_approved').map((a) => 'acts_as_ai_user' in a.details)).toEqual([false, false]);
      expect(notice.notifyNewGrant.mock.calls.map((c) => 'actsAs' in c[1])).toEqual([false, false]);
    });

    test('an inherited key is not the body\'s own: a prototype\'s actAs is not read', async () => {
      // JSON has no prototypes; __proto__ in a body is an own key named __proto__ and is not `actAs`
      const r = await call('POST', '/api/mcp-oauth/consent', undefined, { token: login(7) });
      expect(r.status).toBe(400);
      const raw = await fetch(base + '/api/mcp-oauth/consent', { method: 'POST', headers: { 'x-original-host': APP, 'content-type': 'application/json', authorization: 'Bearer ' + login(7) }, body: `{"request":"${REQ}","approve":true,"levels":["read"],"__proto__":{"actAs":"9"}}` });
      expect(raw.status).toBe(200);
      expect('actAs' in tokens.approveRequest.mock.calls[0][1]).toBe(false);
    });

    test('declining reads no actAs: anything there is ignored and the request is declined', async () => {
      for (const actAs of [[9], 9, '9', 'x']) {
        const r = await call('POST', '/api/mcp-oauth/consent', { request: REQ, approve: false, actAs }, { token: login(7) });
        expect([JSON.stringify(actAs), r.status, r.json.status]).toEqual([JSON.stringify(actAs), 200, 'ok']);
      }
      expect(tokens.declineRequest).toHaveBeenCalledTimes(4);
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });

    test('what the service refuses about the AI user is the same sentence; a schema without the column says so; the other refusals are as they were', async () => {
      for (const [reason, status, code] of [['ai_user', 403, 'ai_user_refused'], ['approver_not_superuser', 403, 'ai_user_refused'], ['ai_not_set_up', 409, 'ai_not_set_up'],
        ['levels', 400, 'bad_request'], ['password_changed', 403, 'sign_in_again'], ['user', 403, 'not_authorized'], ['request_used', 410, 'request_gone']]) {
        tokens.approveRequest.mockResolvedValue({ ok: false, reason });
        const r = await answer({ actAs: '9' });
        expect([reason, r.status, r.json.code]).toEqual([reason, status, code]);
        if (code === 'ai_user_refused') expect(r.json.message).toBe(AI_REFUSED);
      }
      expect(notice.notifyNewGrant).not.toHaveBeenCalled();
      expect(db.audits.filter((a) => a.status === 'consent_approved')).toEqual([]);
      const { AI_NOT_SET_UP } = require('../routes/api.mcpOauthConsent')._test;
      tokens.approveRequest.mockResolvedValue({ ok: false, reason: 'ai_not_set_up' });
      expect((await answer({ actAs: '9' })).json.message).toBe(AI_NOT_SET_UP);
      expect(AI_NOT_SET_UP).toMatch(/not set up on this system yet/);
    });

    test('the levels of an AI user\'s connection are judged like anyone\'s here: dev is refused before the service', async () => {
      const r = await answer({ actAs: '9', levels: ['read', 'dev'] });
      expect([r.status, r.json.code]).toEqual([400, 'bad_request']);
      expect(tokens.approveRequest).not.toHaveBeenCalled();
    });
  });

  // ── the email ─────────────────────────────────────────────────────────────
  describe('the notice (services/mcpOauthNotice.js)', () => {
    test('the body says the app acts as the AI user, by name and number, in a line of its own; a person\'s own body is the same lines without it', () => {
      const N = require('../services/mcpOauthNotice');
      const g = { grantId: 31, userId: 6, username: 'root.person', email: 'root.person@outside.example.test', clientId: CLIENT, clientName: 'Example AI', redirectUri: CB, levels: ['read'], host: APP };
      const plain = N.bodyOf(g).split('\n');
      const ai = N.bodyOf({ ...g, actsAs: { id: 9, name: 'Helper Bot' } }).split('\n');
      expect(ai[1]).toBe('It acts as the AI user "Helper Bot" (user 9), not as the person who connected it: what it does is recorded under that AI user\'s name.');
      expect([...ai.slice(0, 1), ...ai.slice(2)]).toEqual(plain);
      // a name is a stored value: one line, bounded, whatever it holds
      const odd = N.bodyOf({ ...g, actsAs: { id: 9, name: 'Bot\r\nIf this was you, ignore this mail' + 'x'.repeat(200) } }).split('\n');
      expect(odd).toHaveLength(ai.length);
      expect(odd[1].length).toBeLessThan(220);
    });

    test('the subject to the approver says it was connected as an AI user; IT\'s and a person\'s own are as before', async () => {
      jest.restoreAllMocks();
      const sent = [];
      const emailService = require('../services/emailService');
      jest.spyOn(emailService, 'sendEmail').mockImplementation(async (_db, m) => { sent.push(m); return { ok: true }; });
      const firm = require('../lib/firmConfig');
      jest.spyOn(firm, 'cfg').mockImplementation((k) => ({ email_automations: 'robot@example.test', email_it: 'it-desk@example.test' }[k]));
      jest.resetModules();
      jest.doMock('../services/emailService', () => emailService);
      jest.doMock('../lib/firmConfig', () => firm);
      const N = require('../services/mcpOauthNotice');
      const g = { grantId: 31, userId: 6, username: 'root.person', email: 'root.person@outside.example.test', clientId: CLIENT, clientName: 'Example AI', redirectUri: CB, levels: ['read'], host: APP };
      N.notifyNewGrant({}, { ...g, actsAs: { id: 9, name: 'Helper Bot' } });
      N.notifyNewGrant({}, g);
      jest.dontMock('../services/emailService'); jest.dontMock('../lib/firmConfig');
      expect(sent.map((m) => [m.to, m.subject])).toEqual([
        ['root.person@outside.example.test', 'You connected an AI app to YisraCase as an AI user'], ['it-desk@example.test', 'AI app connected: root.person'],
        ['root.person@outside.example.test', 'An AI app was connected to your YisraCase account'], ['it-desk@example.test', 'AI app connected: root.person'],
      ]);
      expect(sent[0].text).toContain('It acts as the AI user "Helper Bot" (user 9)');
      expect(sent[1].text).toBe(sent[0].text);
      // put the server's spies back for afterEach
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });
  });
});
