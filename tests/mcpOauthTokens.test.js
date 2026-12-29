// tests/mcpOauthTokens.test.js
//
/**
 * services/mcpOauthTokens.js (pure parts) and POST /oauth/token, /oauth/revoke
 * in routes/mcpOauth.js (MCP OAuth P1a-2b, ref/MCP_OAUTH_DESIGN.md §7.3, §12).
 *
 * WHAT IS LOCKED
 *   - token shapes: each kind's prefix, and nothing else is a token;
 *   - PKCE S256 against RFC 7636's own example; a wrong, short, long or
 *     odd-charactered verifier fails;
 *   - the refresh reuse rule (decideRefresh) over its WHOLE truth table;
 *   - the routes: dark → 404; app host only; form-encoded only; every field
 *     one string; each service outcome → its OAuth answer (everything about a
 *     dead code or token is invalid_grant; a client learns no reason);
 *     no-store; the limiter keyed on address AND client together; a refusal
 *     is audited with its reason and never with token material; revoke
 *     answers 200 whatever the token was.
 *
 * THE SERVICE'S TRANSACTIONS are proven on a real engine in
 * tests/mcpOauthTokens.mysql.test.js; here the route's collaborators
 * (exchangeCode / refresh / revokeByToken) are spied, which is not the module
 * under test for the route cases. Source pins below hold the two properties
 * a mock cannot show: grant locked before token, and revocations returned
 * rather than thrown.
 *
 * Fixtures are words ('ycoa_not_a_real_token') or minted at run time.
 *
 * Run: npx jest tests/mcpOauthTokens.test.js
 */
'use strict';

jest.setTimeout(20000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const T = require('../services/mcpOauthTokens');
const { generateToken } = require('../lib/token');

describe('token shapes', () => {
  test('each kind by its prefix; anything else is not a token', () => {
    expect(T.kindOfToken(T.PREFIX.code + generateToken())).toBe('code');
    expect(T.kindOfToken(T.PREFIX.access + generateToken())).toBe('access');
    expect(T.kindOfToken(T.PREFIX.refresh + generateToken())).toBe('refresh');
    for (const bad of [undefined, null, 5, '', ['ycoa_' + 'A'.repeat(22)], 'ycoa_not_a_real_token', 'ycoa_' + 'A'.repeat(21), 'ycoa_' + 'A'.repeat(23),
      'ycox_' + 'A'.repeat(22), 'ycro_' + 'A'.repeat(22), ' ycoa_' + 'A'.repeat(22), 'ycoa_' + 'A'.repeat(21) + '-', 'ycoa_' + 'A'.repeat(22) + '\n']) {
      expect([String(bad), T.kindOfToken(bad)]).toEqual([String(bad), null]);
    }
  });
});

describe('PKCE S256', () => {
  // RFC 7636 Appendix B.
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  test('the RFC example passes', () => { expect(T.pkceOk(verifier, challenge)).toBe(true); });
  test.each([
    ['another verifier', 'x' + verifier.slice(1), challenge],
    ['the challenge sent as the verifier (plain)', challenge, challenge],
    ['42 characters', verifier.slice(0, 42), challenge],
    ['129 characters', 'a'.repeat(129), challenge],
    ['a character outside the unreserved set', verifier.slice(0, 42) + '+', challenge],
    ['no verifier', undefined, challenge],
    ['a list', [verifier], challenge],
    ['a challenge of the wrong length', verifier, challenge + 'A'],
    ['no challenge', verifier, null],
  ])('%s fails', (_n, v, c) => { expect(T.pkceOk(v, c)).toBe(false); });
  test('a 128-character verifier is accepted when it matches', () => {
    const v = 'a'.repeat(128);
    const c = require('crypto').createHash('sha256').update(v).digest('base64url');
    expect(T.pkceOk(v, c)).toBe(true);
  });
});

describe('decideRefresh — the whole table', () => {
  const B = [false, true];
  test('unspent: rotate, or expired; the other flags do not matter', () => {
    for (const inWindow of B) for (const hasCipher of B) for (const successorUnspent of B) {
      expect(T.decideRefresh({ spent: false, expired: false, inWindow, hasCipher, successorUnspent })).toBe('rotate');
      expect(T.decideRefresh({ spent: false, expired: true, inWindow, hasCipher, successorUnspent })).toBe('expired');
    }
  });
  test('spent: the same pair again ONLY inside the window, with the ciphertext, the successor unused — else reuse', () => {
    for (const expired of B) for (const inWindow of B) for (const hasCipher of B) for (const successorUnspent of B) {
      const want = inWindow && hasCipher && successorUnspent ? 'replay' : 'reuse';
      expect([inWindow, hasCipher, successorUnspent, T.decideRefresh({ spent: true, expired, inWindow, hasCipher, successorUnspent })]).toEqual([inWindow, hasCipher, successorUnspent, want]);
    }
  });
});

describe('source pins — what a mock cannot show', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'mcpOauthTokens.js'), 'utf8');
  const body = (name) => { const i = src.indexOf(`async function ${name}(`); const j = src.indexOf('\n}\n', i); expect(i).toBeGreaterThan(-1); return src.slice(i, j); };
  test.each([['exchangeCode'], ['refresh'], ['revokeByToken']])('%s locks the grant before it locks the token row', (fn) => {
    const b = body(fn);
    const grant = b.indexOf('lockGrant(conn');
    expect(grant).toBeGreaterThan(-1);
    const tokenLock = b.indexOf('FOR UPDATE');
    if (tokenLock !== -1) expect(grant).toBeLessThan(tokenLock);
    // the first read of the token row takes no lock
    expect(b.slice(0, grant)).not.toMatch(/FOR UPDATE/);
  });
  test('lockGrant really locks: the grant row is read FOR UPDATE', () => {
    expect(body('lockGrant')).toContain('SELECT * FROM mcp_grants WHERE id = ? FOR UPDATE');
  });
  test('a revocation is returned, never thrown (a throw would roll it back)', () => {
    for (const fn of ['exchangeCode', 'refresh', 'revokeByToken', 'resolveAccess']) expect([fn, /\bthrow\b/.test(body(fn))]).toEqual([fn, false]);
    expect((src.match(/await revokeGrant\(conn/g) || []).length).toBe(9);   // the sixth: revokeUserGrants (P1a-4a); the seventh: revokeOne (P1a-4b); the eighth: replacePassword (P1a-4c); the ninth: resolveAccess (P1b-4, the /mcp gate)
    expect(src).toContain('SELECT id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE');   // it locks by primary key, as the rest do
    expect(typeof T.revokeGrant).toBe('function');                 // every later revoker goes through it (it clears the ciphertext)
  });
  test('times are MySQL\'s: the service never compares a Date', () => {
    expect(src).not.toMatch(/Date\.now\(|new Date\(/);
  });
  test('the encryption module is required lazily (it throws at load without its key)', () => {
    expect(src).not.toMatch(/^const \w+ = require\('\.\.\/lib\/credentialCrypto'\)/m);
    expect((src.match(/require\('\.\.\/lib\/credentialCrypto'\)/g) || []).length).toBe(3);
  });
});

// ── the service's order of checks, on a scripted connection ─────────────────
// CI has no MySQL: these run exchangeCode / refresh against a stand-in that
// hands back the rows it is given and records every write, so the checks, what
// each refusal writes, and that a revocation COMMITS are held here too. The
// SQL itself is the twin's.
describe('exchangeCode / refresh — checks and writes (scripted connection)', () => {
  const crypto = require('crypto');
  const HOST = 'app.example.test';
  const CID = 'https://ai.example.test/oauth/client.json';
  const VERIFIER = 'v'.repeat(64);
  const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
  const saved = { key: process.env.CREDENTIALS_ENCRYPTION_KEY, ver: process.env.JWT_VERSION };
  beforeAll(() => { process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64'); });
  beforeEach(() => { delete process.env.JWT_VERSION; });
  afterAll(() => {
    for (const [k, v] of [['CREDENTIALS_ENCRYPTION_KEY', saved.key], ['JWT_VERSION', saved.ver]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  function scripted(over = {}) {
    const st = {
      grant: { id: 5, user_id: 6, mcp_client_id: 2, host: HOST, resource: `https://${HOST}/mcp`, jwt_version: 1, revoked_at: null },
      clientUrl: CID, user: { user_auth: 'authorized' }, levels: ['read'], roles: 'staff',
      token: { id: 40, auth_request_id: 9, rotated_from: null, spent_at: null, successor_enc: null, expired: 0, in_window: 0, since_spent: null },
      request: { redirect_uri: 'https://ai.example.test/callback', code_challenge: CHALLENGE },
      successor: null, ...over,
    };
    const log = { writes: [], tx: [] };
    const one = (r) => [r ? [r] : [], []];
    const conn = {
      async beginTransaction() { log.tx.push('begin'); }, async commit() { log.tx.push('commit'); }, async rollback() { log.tx.push('rollback'); }, release() {}, destroy() {},
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        if (f.startsWith('SELECT id, grant_id FROM mcp_tokens WHERE token_hash = ?')) return one(st.token && { id: st.token.id, grant_id: st.grant.id });
        if (f === 'SELECT * FROM mcp_grants WHERE id = ? FOR UPDATE') return one(st.grant && { ...st.grant });
        if (f.startsWith('SELECT client_id FROM mcp_clients')) return one({ client_id: st.clientUrl });
        if (f.startsWith('SELECT id, auth_request_id, spent_at,') || f.startsWith('SELECT id, rotated_from, spent_at, successor_enc,')) { expect(f).toMatch(/FOR UPDATE$/); return one(st.token); }
        if (f === 'SELECT user_auth, user_type FROM users WHERE user = ?') return one(st.user);
        if (f.startsWith('SELECT redirect_uri, code_challenge FROM mcp_auth_requests')) return one(st.request);
        if (f.startsWith('SELECT spent_at FROM mcp_tokens WHERE rotated_from = ? FOR UPDATE')) return one(st.successor);
        if (f.startsWith('SELECT level FROM mcp_grant_levels')) return [st.levels.map((level) => ({ level })), []];
        if (f === 'SELECT user_auth, roles, user_type FROM users WHERE user = ?') { expect(params).toEqual([st.grant.user_id]); return one({ user_auth: st.user.user_auth, roles: st.roles }); }
        // P3: the firm's switch for the write level, read when a grant holds the level — scripted only when a test says so
        if ('writeSetting' in st && f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') { expect(params).toEqual([['mcp_write_enabled']]); if (st.writeSetting instanceof Error) throw st.writeSetting; return [st.writeSetting == null ? [] : [{ key: 'mcp_write_enabled', value: st.writeSetting }], []]; }
        if (/^(UPDATE|INSERT)/.test(f)) { log.writes.push({ sql: f, params }); return [{ insertId: 77, affectedRows: 1 }, []]; }
        throw new Error('unscripted SQL: ' + f.slice(0, 90));
      },
    };
    return { db: { getConnection: async () => conn }, log, st };
  }
  const CODE = () => T.PREFIX.code + generateToken();
  const REF = () => T.PREFIX.refresh + generateToken();
  const ex = (s, over = {}) => T.exchangeCode(s.db, { code: CODE(), clientId: CID, host: HOST, redirectUri: 'https://ai.example.test/callback', codeVerifier: VERIFIER, ...over });
  const rf = (s, over = {}) => T.refresh(s.db, { refreshToken: REF(), clientId: CID, host: HOST, ...over });
  const kinds = (log) => log.writes.map((w) => (/SET revoked_at/.test(w.sql) ? 'REVOKE' : /^INSERT INTO mcp_tokens .*'access'/.test(w.sql) ? 'ACCESS' : /^INSERT INTO mcp_tokens .*'refresh'/.test(w.sql) ? 'REFRESH'
    : /SET spent_at = UTC_TIMESTAMP\(\) WHERE id/.test(w.sql) ? 'SPEND' : /SET spent_at = UTC_TIMESTAMP\(\), successor_enc = \?/.test(w.sql) ? 'SPEND+SEAL' : /SET successor_enc = NULL/.test(w.sql) ? 'CLEAR' : /SET last_used_at/.test(w.sql) ? 'USED' : 'OTHER'));


  test('the scope a token answer states holds `write` only while the firm\'s switch is on (P3): off, absent, another word or unreadable, it is left out — code and refresh alike', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const [writeSetting, scope] of [['1', 'read write'], ['0', 'read'], [null, 'read'], ['true', 'read'], [new Error('settings table unreadable'), 'read']]) {
      for (const go of [ex, rf]) {
        const r = await go(scripted({ levels: ['read', 'write'], writeSetting }));
        expect([String(writeSetting), r.ok, r.body.scope]).toEqual([String(writeSetting), true, scope]);
      }
    }
    // a grant without the level: the switch is not read (the script would throw on it) and changes nothing
    expect((await ex(scripted({ levels: ['read'] }))).body.scope).toBe('read');
    // with developer tools beside it, each is judged on its own
    expect((await ex(scripted({ levels: ['read', 'write', 'dev'], roles: 'staff,su', writeSetting: '0' }))).body.scope).toBe('read dev');
    expect((await ex(scripted({ levels: ['read', 'write', 'dev'], roles: 'staff', writeSetting: '1' }))).body.scope).toBe('read write');
    console.error.mockRestore();
  });
  test('a good code: spent, then an access and a refresh token, committed', async () => {
    const s = scripted();
    const r = await ex(s);
    expect(r).toMatchObject({ ok: true, grantId: 5, body: { token_type: 'Bearer', expires_in: 3600, scope: 'read' } });
    expect(kinds(s.log)).toEqual(['SPEND', 'ACCESS', 'REFRESH', 'USED']);
    expect(s.log.tx).toEqual(['begin', 'commit']);
    const written = JSON.stringify(s.log.writes);
    expect(written).not.toContain(r.body.access_token); expect(written).not.toContain(r.body.refresh_token);
  });

  test.each([
    ['a wrong verifier', {}, { codeVerifier: 'w'.repeat(64) }, 'pkce_failed'],
    ['no verifier', {}, { codeVerifier: undefined }, 'pkce_failed'],
    ['another return address', {}, { redirectUri: 'https://ai.example.test/callback/' }, 'redirect_uri_mismatch'],
    ['another client', {}, { clientId: 'https://ai.example.test/oauth/other.json' }, 'client_mismatch'],
    ['another host', {}, { host: 'app2.example.test' }, 'host_mismatch'],
    ['no host', {}, { host: undefined }, 'host_mismatch'],
    ['another resource', {}, { resource: 'https://app2.example.test/mcp' }, 'resource_mismatch'],
    ['an expired code', { token: { id: 40, auth_request_id: 9, spent_at: null, expired: 1 } }, {}, 'code_expired'],
    ['a revoked grant', { grant: { id: 5, user_id: 6, mcp_client_id: 2, host: HOST, resource: `https://${HOST}/mcp`, jwt_version: 1, revoked_at: new Date() } }, {}, 'grant_revoked'],
    ['its request gone', { request: null }, {}, 'code_unknown'],
    ['an unknown code', { token: null }, {}, 'code_unknown'],
  ])('a code with %s is refused and NOTHING is written', async (_n, over, args, reason) => {
    const s = scripted(over);
    const r = await ex(s, args);
    expect([r.ok, r.reason]).toEqual([false, reason]);
    expect(s.log.writes).toEqual([]);
  });

  test('a code used twice: the grant is revoked, no token is made, and the revocation COMMITS', async () => {
    const s = scripted({ token: { id: 40, auth_request_id: 9, spent_at: new Date(), expired: 0 } });
    expect(await ex(s)).toEqual({ ok: false, reason: 'code_replay', grantId: 5, revoked: true });
    expect(kinds(s.log)).toEqual(['REVOKE', 'CLEAR']);
    expect(s.log.writes[0].params).toEqual(['code_replay', null, 5]);
    expect(s.log.tx).toEqual(['begin', 'commit']);
  });

  test.each([
    ['unauthorized', { user_auth: 'unauthorized' }], ['gone', null], ['blank', { user_auth: '' }],
  ])('the user is %s: refused, the grant revoked as user_disabled, committed', async (_n, user) => {
    for (const run of [ex, rf]) {
      const s = scripted({ user });
      expect(await run(s)).toMatchObject({ ok: false, reason: 'user_not_authorized', revoked: true });
      expect(kinds(s.log)).toEqual(['REVOKE', 'CLEAR']);
      expect(s.log.writes[0].params[0]).toBe('user_disabled');
      expect(s.log.tx).toEqual(['begin', 'commit']);
    }
  });

  describe('the log-everyone-out version', () => {
    const grantV = (v) => ({ grant: { id: 5, user_id: 6, mcp_client_id: 2, host: HOST, resource: `https://${HOST}/mcp`, jwt_version: v, revoked_at: null } });
    test.each([
      ['unset', undefined, 2], ['a typo', 'v2', 2], ['blank', '', 2], ['a decimal', '2.5', 1], ['negative', '-1', 1],
    ])('env %s: NOT checked — a grant made under another version still refreshes, and is never revoked', async (_n, env, grantVer) => {
      if (env === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = env;
      expect(T.currentJwtVersion()).toBe(null);
      const s = scripted(grantV(grantVer));
      expect((await rf(s)).ok).toBe(true);
      expect(kinds(s.log)).not.toContain('REVOKE');
    });
    test('two differing whole numbers: revoked as jwt_version; the same number: fine', async () => {
      process.env.JWT_VERSION = '3';
      expect(T.currentJwtVersion()).toBe(3);
      const s = scripted(grantV(2));
      expect(await rf(s)).toMatchObject({ ok: false, reason: 'jwt_version', revoked: true });
      expect(s.log.writes[0].params[0]).toBe('jwt_version');
      expect((await rf(scripted(grantV(3)))).ok).toBe(true);
      expect((await rf(scripted(grantV('3')))).ok).toBe(true);     // however the driver hands the column back
    });
  });

  test('the scope a token answer STATES holds dev only while the gate would give it: the grant\'s person may hold it now — at the exchange, a refresh and a replayed refresh', async () => {
    const levels = ['read', 'dev'];
    const pair = { access_token: 'ycoa_not_a_real_token', refresh_token: 'ycor_not_a_real_token' };
    const replay = () => ({ id: 40, rotated_from: null, spent_at: 'x', successor_enc: require('../lib/credentialCrypto').encrypt(JSON.stringify(pair)), expired: 0, in_window: 1, since_spent: 5 });
    for (const [roles, scope] of [['su', 'read dev'], ['staff', 'read'], ['', 'read']]) {
      expect([roles, (await ex(scripted({ levels, roles }))).body.scope]).toEqual([roles, scope]);
      expect([roles, (await rf(scripted({ levels, roles, token: { id: 40, rotated_from: null, spent_at: null, successor_enc: null, expired: 0, in_window: 0 } }))).body.scope]).toEqual([roles, scope]);
      expect([roles, (await rf(scripted({ levels, roles, token: replay(), successor: { spent_at: null } }))).body.scope]).toEqual([roles, scope]);
    }
    // a disabled superuser's row never may (and such a grant is refused before any answer); a level off the list is not stated either
    jest.spyOn(require('../lib/mcpLevels'), 'isShipped').mockImplementation((l) => l === 'read');
    try { expect((await ex(scripted({ levels, roles: 'su' }))).body.scope).toBe('read'); } finally { jest.restoreAllMocks(); }
    // read alone: the users row is not asked for at all
    const plain = scripted();
    expect((await ex(plain)).body.scope).toBe('read');
  });

  test('refresh, unspent and live: a new pair; the old row spent and holding the pair ENCRYPTED', async () => {
    const s = scripted({ token: { id: 40, rotated_from: 33, spent_at: null, successor_enc: null, expired: 0, in_window: 0 } });
    const r = await rf(s);
    expect(r.ok).toBe(true);
    expect(kinds(s.log)).toEqual(['CLEAR', 'ACCESS', 'REFRESH', 'USED', 'SPEND+SEAL', 'CLEAR']);
    const refreshInsert = s.log.writes[2];
    expect(refreshInsert.params[2]).toBe(40);                                  // rotated_from = the token presented
    const sealWrite = s.log.writes[4];
    expect(sealWrite.params[0].startsWith('ENCv1:')).toBe(true);
    expect(sealWrite.params[0]).not.toContain(r.body.refresh_token.slice(5));
    expect(JSON.parse(require('../lib/credentialCrypto').decrypt(sealWrite.params[0]))).toEqual({ access_token: r.body.access_token, refresh_token: r.body.refresh_token });
    expect(s.log.writes[5].params).toEqual([33]);                              // the row before it loses its ciphertext
  });

  test('refresh, spent, inside its window with the ciphertext and an unused successor: the stored pair, nothing minted', async () => {
    const pair = { access_token: 'ycoa_not_a_real_token', refresh_token: 'ycor_not_a_real_token' };
    const enc = require('../lib/credentialCrypto').encrypt(JSON.stringify(pair));
    const s = scripted({ token: { id: 40, rotated_from: null, spent_at: new Date(), successor_enc: enc, expired: 0, in_window: 1, since_spent: 15 }, successor: { spent_at: null } });
    const r = await rf(s);
    expect(r).toMatchObject({ ok: true, replayed: true, body: { ...pair, expires_in: 3585 } });
    expect(kinds(s.log)).toEqual(['CLEAR']);                                   // only the expired-ciphertext sweep statement
  });

  test.each([
    ['its successor used', { in_window: 1, enc: true }, { spent_at: new Date() }],
    ['no successor row', { in_window: 1, enc: true }, null],
    ['the window over', { in_window: 0, enc: true }, { spent_at: null }],
    ['the ciphertext gone', { in_window: 1, enc: false }, { spent_at: null }],
  ])('refresh, spent, with %s: REUSE — revoked, nothing minted, committed', async (_n, t, successor) => {
    const s = scripted({ token: { id: 40, rotated_from: null, spent_at: new Date(), successor_enc: t.enc ? 'ENCv1:xx' : null, expired: 0, in_window: t.in_window, since_spent: 5 }, successor });
    expect(await rf(s)).toEqual({ ok: false, reason: 'refresh_reuse', grantId: 5, revoked: true });
    expect(kinds(s.log)).toEqual(['CLEAR', 'REVOKE', 'CLEAR']);
    expect(s.log.writes[1].params).toEqual(['refresh_reuse', null, 5]);
    expect(s.log.tx).toEqual(['begin', 'commit']);
  });

  test('refresh, unspent but expired: refused, nothing revoked or minted', async () => {
    const s = scripted({ token: { id: 40, rotated_from: null, spent_at: null, successor_enc: null, expired: 1, in_window: 0 } });
    expect(await rf(s)).toEqual({ ok: false, reason: 'refresh_expired', grantId: 5 });
    expect(kinds(s.log)).toEqual(['CLEAR']);
  });

  test('the grant\'s checks come before the reuse rule: another client presenting a spent token revokes nothing', async () => {
    const s = scripted({ token: { id: 40, rotated_from: null, spent_at: new Date(), successor_enc: null, expired: 0, in_window: 0 } });
    expect(await rf(s, { clientId: 'https://ai.example.test/oauth/other.json' })).toMatchObject({ ok: false, reason: 'client_mismatch', revoked: false });
    expect(s.log.writes).toEqual([]);
  });

  test('the allowance spent: refused before anything is written, for a code and a refresh', async () => {
    for (const run of [ex, rf]) {
      const s = scripted();
      expect(await run(s, { limitGrant: () => true })).toEqual({ ok: false, reason: 'slow_down', grantId: 5 });
      expect(s.log.writes).toEqual([]);
    }
  });

  test('not a token by shape: refused without opening a connection', async () => {
    const db = { getConnection: jest.fn() };
    expect(await T.exchangeCode(db, { code: 'nope', clientId: CID, host: HOST })).toEqual({ ok: false, reason: 'code_unknown' });
    expect(await T.refresh(db, { refreshToken: T.PREFIX.access + generateToken(), clientId: CID, host: HOST })).toEqual({ ok: false, reason: 'refresh_unknown' });
    expect(await T.revokeByToken(db, { token: T.PREFIX.code + generateToken(), clientId: CID })).toEqual({ revoked: false });
    expect(db.getConnection).not.toHaveBeenCalled();
  });
});

// ── approve / decline on a scripted connection (CI has no MySQL) ────────────
describe('approveRequest / declineRequest — checks and writes (scripted connection)', () => {
  const HOST = 'app.example.test';
  const RID = 'Rq'.repeat(11);
  function scripted(over = {}) {
    const st = { request: { id: 9, mcp_client_id: 2, redirect_uri: 'https://ai.example.test/callback', resource: `https://${HOST}/mcp`, host: HOST, state: 'st-1', used_at: null, expired: 0 }, user: { user_auth: 'authorized' }, ...over };
    const writes = []; const tx = []; const reads = [];
    const conn = {
      async beginTransaction() { tx.push('begin'); }, async commit() { tx.push('commit'); }, async rollback() { tx.push('rollback'); }, release() {}, destroy() {},
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        if (f.startsWith('SELECT *, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_auth_requests WHERE request_hash = ? FOR UPDATE')) return [st.request ? [{ ...st.request }] : [], []];
        // the approval reads the row under a share lock, with the password version; the decline reads only whether the person may
        if (f === 'SELECT user_auth, password_version FROM users WHERE user = ? FOR SHARE') { reads.push('approve'); return [st.user ? [{ password_version: 0, ...st.user }] : [], []]; }
        if (f === 'SELECT user_auth FROM users WHERE user = ?') { reads.push('decline'); return [st.user ? [st.user] : [], []]; }
        if (/^(INSERT|UPDATE)/.test(f)) { writes.push({ sql: f, params }); return [{ insertId: 31, affectedRows: 1 }, []]; }
        throw new Error('unscripted SQL: ' + f.slice(0, 90));
      },
    };
    return { db: { getConnection: async () => conn }, writes, tx, reads };
  }
  const yes = (s, over = {}) => T.approveRequest(s.db, { requestId: RID, userId: 6, host: HOST, levels: ['read'], ...over });
  const no = (s, over = {}) => T.declineRequest(s.db, { requestId: RID, userId: 6, host: HOST, ...over });

  test('approve: a grant on the REQUEST\'s host, its level, a code, the request spent — and the address to go back to', async () => {
    const s = scripted();
    const r = await yes(s, { resetRiskAck: true });
    expect(r.ok && r.grantId).toBe(31);
    expect(r.redirectUrl).toMatch(/^https:\/\/ai\.example\.test\/callback\?code=ycoc_[A-Za-z0-9]{22}&state=st-1&iss=https%3A%2F%2Fapp\.example\.test$/);
    expect(s.writes.map((w) => w.sql.split(' ').slice(0, 3).join(' '))).toEqual(['INSERT INTO mcp_grants', 'INSERT INTO mcp_grant_levels', 'INSERT INTO mcp_tokens', 'UPDATE mcp_auth_requests SET']);
    expect(s.writes[0].params.slice(0, 6)).toEqual([6, 2, 9, 'https://ai.example.test/callback', `https://${HOST}/mcp`, HOST]);
    expect(s.writes[0].sql).toMatch(/VALUES \(\?, \?, \?, \?, \?, \?, \?, UTC_TIMESTAMP\(\)\)$/);
    expect(JSON.stringify(s.writes)).not.toContain(r.redirectUrl.match(/ycoc_[A-Za-z0-9]{22}/)[0]);
    expect(s.tx).toEqual(['begin', 'commit']);
  });

  test('the acknowledgement is recorded only for a real true', async () => {
    for (const ack of [undefined, false, 'true', 1]) {
      const s = scripted();
      await yes(s, { resetRiskAck: ack });
      expect(s.writes[0].sql).toMatch(/\?, NULL\)$/);
    }
  });

  test.each([
    ['another app host', {}, { host: 'app2.example.test' }, 'host_mismatch'],
    ['no host', {}, { host: undefined }, 'host_mismatch'],
    ['a disabled user', { user: { user_auth: 'disabled' } }, {}, 'user'],
    ['an unknown user', { user: null }, {}, 'user'],
    ['an answered request', { request: { id: 9, host: HOST, used_at: new Date(), expired: 0 } }, {}, 'request_used'],
    ['an expired request', { request: { id: 9, host: HOST, used_at: null, expired: 1 } }, {}, 'request_expired'],
    ['an unknown request', { request: null }, {}, 'request_unknown'],
  ])('%s: refused for yes AND for no, and nothing is written', async (_n, over, args, reason) => {
    for (const run of [yes, no]) {
      const s = scripted(over);
      expect(await run(s, args)).toEqual({ ok: false, reason });
      expect(s.writes).toEqual([]);
    }
  });

  test('the password behind the approval must be the CURRENT one: the version handed in equals the row\'s, or nothing is made; a decline needs none', async () => {
    for (const password_version of [3, '3']) {                   // however the driver hands the number over
      for (const passwordVersion of [undefined, null, 0, 2, 4, '3', 3.5, [3], NaN, true]) {
        const s = scripted({ user: { user_auth: 'authorized', password_version } });
        expect([String(passwordVersion), await yes(s, { passwordVersion })]).toEqual([String(passwordVersion), { ok: false, reason: 'password_changed' }]);
        expect([s.writes, s.reads]).toEqual([[], ['approve']]);
      }
      const ok = scripted({ user: { user_auth: 'authorized', password_version } });
      expect((await yes(ok, { passwordVersion: 3 })).ok).toBe(true);
      expect(ok.writes).toHaveLength(4);
    }
    // never changed since the column: a token with no claim (absent, or 0) counts — and no other number does
    expect((await yes(scripted(), {})).ok).toBe(true);
    expect((await yes(scripted(), { passwordVersion: 0 })).ok).toBe(true);
    expect(await yes(scripted(), { passwordVersion: 1 })).toEqual({ ok: false, reason: 'password_changed' });
    expect(await yes(scripted(), { passwordVersion: null })).toEqual({ ok: false, reason: 'password_changed' });   // only ABSENT reads as 0
    // a disabled person is refused as that, whatever the version
    expect(await yes(scripted({ user: { user_auth: 'disabled', password_version: 3 } }), { passwordVersion: 3 })).toEqual({ ok: false, reason: 'user' });
    // saying no is not a connection
    const d = scripted({ user: { user_auth: 'authorized', password_version: 3 } });
    expect((await no(d)).ok).toBe(true);
    expect(d.reads).toEqual(['decline']);
  });

  test('decline: the request spent as declined, nothing else; back with access_denied', async () => {
    const s = scripted();
    const r = await no(s);
    expect(r).toEqual({ ok: true, redirectUrl: 'https://ai.example.test/callback?error=access_denied&state=st-1&iss=https%3A%2F%2Fapp.example.test' });
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0].sql).toMatch(/^UPDATE mcp_auth_requests SET used_at = UTC_TIMESTAMP\(\), outcome = 'declined'/);
  });
});

// ── the routes ──────────────────────────────────────────────────────────────

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const RESOURCE = `https://${APP}/mcp`;

describe('POST /oauth/token and /oauth/revoke', () => {
  let server; let base; let db; let tokens;
  const A = () => 'ycoa_' + generateToken();
  const pairBody = { access_token: 'ycoa_not_a_real_token', token_type: 'Bearer', expires_in: 3600, refresh_token: 'ycor_not_a_real_token', scope: 'read' };

  function makeDb() {
    const d = { settings: { mcp_oauth_enabled: 'su', mcp_oauth_client_hosts: '["ai.example.test","ai2.example.test"]' }, audits: [], statements: [],
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push(f);
        if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []];
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], route: params[3], status: params[5], ip: params[8], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
        throw new Error('unexpected SQL: ' + f.slice(0, 100));
      } };
    return d;
  }

  beforeEach(async () => {
    jest.resetModules();
    db = makeDb();
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: 'www.example.test', is_primary: 1 }, { id: 3, hostname: APP, role: 'app' }] });
    tokens = require('../services/mcpOauthTokens');
    jest.spyOn(tokens, 'exchangeCode').mockResolvedValue({ ok: true, body: pairBody, grantId: 7 });
    jest.spyOn(tokens, 'refresh').mockResolvedValue({ ok: true, body: pairBody, grantId: 7 });
    jest.spyOn(tokens, 'revokeByToken').mockResolvedValue({ revoked: false });
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));   // as server.js
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(require('../routes/mcpOauth'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { jest.restoreAllMocks(); await new Promise((r) => server.close(r)); });

  async function post(p, fields, { host = APP, type = 'application/x-www-form-urlencoded', headers = {}, raw } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(fields || {})) { if (v === undefined) continue; for (const x of [].concat(v)) qs.append(k, x); }
    const r = await fetch(base + p, { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'x-original-host': host, 'content-type': type, ...headers }, body: raw !== undefined ? raw : qs.toString() });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: r.status, headers: r.headers, text, json };
  }
  const codeReq = (over = {}) => ({ grant_type: 'authorization_code', client_id: CLIENT, code: 'ycoc_not_a_real_code', redirect_uri: 'https://ai.example.test/callback', code_verifier: 'v'.repeat(43), resource: RESOURCE, ...over });
  const refReq = (over = {}) => ({ grant_type: 'refresh_token', client_id: CLIENT, refresh_token: 'ycor_not_a_real_token', ...over });

  test.each([[undefined], ['0'], [''], ['true']])('dark (%p): both routes 404 and the service is never called', async (v) => {
    if (v === undefined) delete db.settings.mcp_oauth_enabled; else db.settings.mcp_oauth_enabled = v;
    expect((await post('/oauth/token', codeReq())).status).toBe(404);
    expect((await post('/oauth/revoke', { token: A(), client_id: CLIENT })).status).toBe(404);
    expect([tokens.exchangeCode.mock.calls.length, tokens.revokeByToken.mock.calls.length, db.audits.length]).toEqual([0, 0, 0]);
  });

  test('another host: 404 and the setting is not read', async () => {
    for (const host of ['www.example.test', 'nobody.example.test', `${APP}/x`]) {
      expect((await post('/oauth/token', codeReq(), { host })).status).toBe(404);
      expect((await post('/oauth/revoke', { token: A(), client_id: CLIENT }, { host })).status).toBe(404);
    }
    expect(db.statements).toEqual([]);
  });

  test('a code exchange: the service gets exactly the fields, the answer is its body, never cached', async () => {
    const r = await post('/oauth/token', codeReq());
    expect([r.status, r.json]).toEqual([200, pairBody]);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('pragma')).toBe('no-cache');
    expect(tokens.exchangeCode).toHaveBeenCalledTimes(1);
    const [dbArg, p] = tokens.exchangeCode.mock.calls[0];
    expect(dbArg).toBe(db);
    expect({ ...p, limitGrant: typeof p.limitGrant }).toEqual({ code: 'ycoc_not_a_real_code', clientId: CLIENT, host: APP, redirectUri: 'https://ai.example.test/callback', codeVerifier: 'v'.repeat(43), resource: RESOURCE, limitGrant: 'function' });
    expect(db.audits).toEqual([]);
  });

  test('a refresh: the fields; resource is optional and then not passed', async () => {
    expect((await post('/oauth/token', refReq())).status).toBe(200);
    const p = tokens.refresh.mock.calls[0][1];
    expect({ ...p, limitGrant: typeof p.limitGrant }).toEqual({ refreshToken: 'ycor_not_a_real_token', clientId: CLIENT, host: APP, resource: undefined, limitGrant: 'function' });
  });

  test.each([
    ['JSON body', codeReq(), { type: 'application/json', raw: JSON.stringify(codeReq()) }, 'invalid_request'],
    ['no content type', codeReq(), { type: 'text/plain' }, 'invalid_request'],
  ])('%s → 400 %s', async (_n, fields, opts, error) => {
    const r = await post('/oauth/token', fields, opts);
    expect([r.status, r.json.error]).toEqual([400, error]);
    expect(tokens.exchangeCode).not.toHaveBeenCalled();
  });

  test.each([
    ['no grant_type', codeReq({ grant_type: undefined }), 'invalid_request'],
    ['password grant', codeReq({ grant_type: 'password' }), 'unsupported_grant_type'],
    ['client_credentials', codeReq({ grant_type: 'client_credentials' }), 'unsupported_grant_type'],
    ['grant_type twice', codeReq({ grant_type: ['authorization_code', 'authorization_code'] }), 'invalid_request'],
    ['no client_id', codeReq({ client_id: undefined }), 'invalid_request'],
    ['client_id twice', codeReq({ client_id: [CLIENT, CLIENT] }), 'invalid_request'],
    ['client_id over 500', codeReq({ client_id: 'https://ai.example.test/' + 'a'.repeat(500) }), 'invalid_request'],
    ['no code', codeReq({ code: undefined }), 'invalid_request'],
    ['code twice', codeReq({ code: ['a', 'b'] }), 'invalid_request'],
    ['no redirect_uri', codeReq({ redirect_uri: undefined }), 'invalid_request'],
    ['no code_verifier', codeReq({ code_verifier: undefined }), 'invalid_request'],
    ['code_verifier twice', codeReq({ code_verifier: ['a', 'b'] }), 'invalid_request'],
    ['another host\'s resource', codeReq({ resource: 'https://other.example.test/mcp' }), 'invalid_target'],
    ['resource twice', codeReq({ resource: [RESOURCE, RESOURCE] }), 'invalid_target'],
    ['no refresh_token', refReq({ refresh_token: undefined }), 'invalid_request'],
    ['refresh_token twice', refReq({ refresh_token: ['a', 'b'] }), 'invalid_request'],
  ])('%s → 400 %s, the service not called', async (_n, fields, error) => {
    const r = await post('/oauth/token', fields);
    expect([r.status, r.json.error]).toEqual([400, error]);
    expect([tokens.exchangeCode.mock.calls.length, tokens.refresh.mock.calls.length]).toEqual([0, 0]);
  });

  test.each([
    ['code_unknown', false], ['code_expired', false], ['code_replay', true], ['pkce_failed', false], ['redirect_uri_mismatch', false],
    ['client_mismatch', false], ['resource_mismatch', false], ['grant_revoked', false], ['jwt_version', true], ['user_not_authorized', true],
    ['refresh_unknown', false], ['refresh_expired', false], ['refresh_reuse', true],
  ])('service says %s → 400 invalid_grant with no reason; the reason is in the audit row', async (reason, revoked) => {
    const secret = 'ycor_' + generateToken();
    tokens.refresh.mockResolvedValue({ ok: false, reason, grantId: 7, revoked });
    const r = await post('/oauth/token', refReq({ refresh_token: secret }));
    expect([r.status, r.json]).toEqual([400, { error: 'invalid_grant', error_description: 'the code or token is not valid; start the connection again' }]);
    expect(r.text).not.toContain(reason);
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ tool: 'mcpOauth', route: '/oauth/token', status: revoked ? 'token_refused_grant_revoked' : 'token_refused',
      details: { reason, grant_type: 'refresh_token', client_id: CLIENT, grant_id: 7, host: APP } });
    expect(db.audits[0].raw).not.toContain(secret);
    expect(db.audits[0].raw).not.toContain(secret.slice(5));
  });

  test('audit rows never carry a code or a verifier either', async () => {
    const code = 'ycoc_' + generateToken(); const verifier = 'q'.repeat(50);
    tokens.exchangeCode.mockResolvedValue({ ok: false, reason: 'pkce_failed', grantId: 3 });
    await post('/oauth/token', codeReq({ code, code_verifier: verifier }));
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0].raw).not.toContain(code);
    expect(db.audits[0].raw).not.toContain(verifier);
  });

  test('the per-grant allowance: the function handed to the service says no after 30 calls for one grant, and counts grants apart', async () => {
    await post('/oauth/token', refReq());
    const { limitGrant } = tokens.refresh.mock.calls[0][1];
    for (let i = 0; i < 30; i++) expect(limitGrant(7)).toBe(false);
    expect(limitGrant(7)).toBe(true);
    expect(limitGrant(8)).toBe(false);
  });

  test('service says slow_down → 429 slow_down', async () => {
    tokens.refresh.mockResolvedValue({ ok: false, reason: 'slow_down', grantId: 7 });
    const r = await post('/oauth/token', refReq());
    expect([r.status, r.json.error]).toEqual([429, 'slow_down']);
  });

  test('the request limiter is per address AND client host: 300 a minute; another approved host or another address is not stopped', async () => {
    const hit = (over, headers) => post('/oauth/token', refReq(over), { headers });
    const results = [];
    for (let i = 0; i < 300; i += 50) results.push(...await Promise.all(Array.from({ length: 50 }, () => hit())));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const over = await hit();
    expect([over.status, over.json.error]).toEqual([429, 'slow_down']);
    expect(tokens.refresh).toHaveBeenCalledTimes(300);
    expect((await hit({ client_id: 'https://ai.example.test/oauth/other.json' })).status).toBe(429);     // the same host: the same bucket
    expect((await hit({ client_id: 'https://ai2.example.test/oauth/client.json' })).status).toBe(200);   // another approved host has its own
    expect((await hit({}, { 'x-forwarded-for': '198.51.100.77' })).status).toBe(200);
  });

  test('an invented client id buys no fresh allowance: every id that could not be a client shares one bucket per address', async () => {
    const hit = (i, headers) => post('/oauth/token', refReq({ client_id: `made-up-${i}` }), { headers });
    const results = [];
    for (let i = 0; i < 300; i += 50) results.push(...await Promise.all(Array.from({ length: 50 }, (_, k) => hit(i + k))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect((await hit(9001)).status).toBe(429);
    expect((await post('/oauth/token', refReq({ client_id: 'https://evil.example.test/c.json' }))).status).toBe(429);   // not an approved host: the same bucket
    expect((await post('/oauth/token', refReq())).status).toBe(200);                                                  // the real client is untouched
    expect((await hit(9002, { 'x-forwarded-for': '198.51.100.78' })).status).toBe(200);
  });

  test('nor does an invented path on an APPROVED host: the allowance is per address and client host', async () => {
    const h = { 'x-forwarded-for': '198.51.100.79' };
    const hit = (i) => post('/oauth/token', refReq({ client_id: `https://ai.example.test/invented-${i}` }), { headers: h });
    const results = [];
    for (let i = 0; i < 300; i += 50) results.push(...await Promise.all(Array.from({ length: 50 }, (_, k) => hit(i + k))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect((await hit(9001)).status).toBe(429);
    expect((await post('/oauth/token', refReq(), { headers: h })).status).toBe(429);                       // the same host from that address: the same bucket
    expect((await post('/oauth/token', refReq({ client_id: 'made-up' }), { headers: h })).status).toBe(200); // the unknown bucket is another
    expect((await post('/oauth/token', refReq())).status).toBe(200);                                       // another address is untouched
  });

  describe('revoke', () => {
    test('200 {} whether or not anything was revoked; the service gets the token and the client', async () => {
      const tok = A();
      const r = await post('/oauth/revoke', { token: tok, client_id: CLIENT, token_type_hint: 'access_token' });
      expect([r.status, r.json, r.headers.get('cache-control')]).toEqual([200, {}, 'no-store']);
      expect(tokens.revokeByToken.mock.calls[0][1]).toEqual({ token: tok, clientId: CLIENT });
      expect(db.audits).toEqual([]);
    });
    test('a revocation that happened is audited, without the token', async () => {
      const tok = A();
      tokens.revokeByToken.mockResolvedValue({ revoked: true, grantId: 9 });
      const r = await post('/oauth/revoke', { token: tok, client_id: CLIENT });
      expect([r.status, r.json]).toEqual([200, {}]);
      expect(db.audits).toHaveLength(1);
      expect(db.audits[0]).toMatchObject({ route: '/oauth/revoke', status: 'grant_revoked_by_client', details: { grant_id: 9, client_id: CLIENT, host: APP } });
      expect(db.audits[0].raw).not.toContain(tok);
    });
    test.each([['no token', { client_id: CLIENT }], ['token twice', { token: ['a', 'b'], client_id: CLIENT }], ['no client_id', { token: 'x' }]])('%s → 400 invalid_request', async (_n, fields) => {
      const r = await post('/oauth/revoke', fields);
      expect([r.status, r.json.error]).toEqual([400, 'invalid_request']);
      expect(tokens.revokeByToken).not.toHaveBeenCalled();
    });
  });

  test('the catalog: six public routes, none proposable by Casey', () => {
    const catalog = require('../lib/routeCatalog');
    const app = express();
    app.use(require('../routes/mcpOauth'));
    const got = catalog.buildCatalog(app).rows.map((r) => [`${r.method} ${r.path}`, r.authClass, r.proposable]).sort();
    expect(got).toEqual([
      ['GET /.well-known/oauth-authorization-server', 'public', false],
      ['GET /.well-known/oauth-protected-resource', 'public', false],
      ['GET /.well-known/oauth-protected-resource/mcp', 'public', false],
      ['GET /oauth/authorize', 'public', false],
      ['POST /oauth/revoke', 'public', false],
      ['POST /oauth/token', 'public', false],
    ]);
  });
});
