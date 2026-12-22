// tests/oauthService.lock.test.js
//
/**
 * oauthService's refresh lock (Tenancy T5) — on ONE session, per database.
 *
 * THE BUG THIS FIXES (present before T5): _refreshUnderLock took GET_LOCK and
 * RELEASE_LOCK through db.query on the POOL its callers pass (req.db, the
 * credentialInjection / zohoSign / connections-sweep handles). A pool hands
 * each statement to whichever session is free, so the GET and the RELEASE
 * could land on different sessions: RELEASE_LOCK then answers 0 and the lock
 * stays on an idle pooled connection, refusing every later refresh of that
 * credential from any other session. The first test is that bug, written
 * against the old code shape and failing on it (TEN_T5 report); it stays as
 * the regression test.
 *
 * Now: a handle with getConnection gets ONE pinned connection for the lock
 * statements only — the credential reads/writes and the provider POST stay on
 * the handle, as before; a single connection (no getConnection) is used as
 * is. The name is lib/dbLock's `oauth_refresh_<id>:<DATABASE()>` and nothing
 * else (Tenancy T5b: the bare name of the T5 rollout is gone). A RELEASE that
 * fails destroys the pinned connection and never masks the body's error; so
 * does a GET_LOCK that throws (it may have been applied).
 *
 * Harness: tests/helpers/lockSessions.js (per-session MySQL lock semantics);
 * fetch is stubbed; alerting mocked.
 *
 *   npx jest tests/oauthService.lock.test.js
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { encrypt } = require('../lib/credentialCrypto');
const oauthService = require('../services/oauthService');
const dbLock = require('../lib/dbLock');
const { lockWorld, lockSteps } = require('./helpers/lockSessions');

const http = require('http');
const REAL_FETCH = global.fetch;     // captured before any test stubs it

const ID = 8;
const BASE = `oauth_refresh_${ID}`;

function credRow(over = {}) {
  return {
    id: ID, name: 'Provider', type: 'oauth2',
    config: JSON.stringify({ token_url: 'https://provider.example/token', client_id: 'cid' }),
    allowed_urls: null, access_token: null, refresh_token: encrypt('refresh-0'),
    access_token_expires_at: null, refresh_token_expires_at: null, last_refreshed_at: null,
    oauth_status: 'connected', oauth_state: null, oauth_pkce_verifier: null,
    oauth_last_error: null, oauth_last_error_at: null, refresh_failure_count: 0, verbose: 0,
    ...over,
  };
}

function world({ row = credRow(), releaseThrows = false, getThrows = false } = {}) {
  const writes = [];
  const w = lockWorld({
    handle(session, s, params) {
      if (/^SELECT id, name, type, config, allowed_urls/.test(s)) {
        return [[row]];
      }
      if (/^UPDATE credentials SET/.test(s)) { writes.push([session, s, params]); return [{ affectedRows: 1 }]; }
      if (/^SELECT refresh_failure_count FROM credentials/.test(s)) return [[{ refresh_failure_count: 1 }]];
      if (/^SELECT id, name FROM credentials WHERE oauth_state = \?/.test(s)) return [[{ id: ID, name: row.name }]];
      throw new Error(`unscripted ${session}: ${s}`);
    },
  });
  if (releaseThrows || getThrows) {
    const pool = w.pool();
    const getConnection = pool.getConnection;
    pool.getConnection = async () => {
      const c = await getConnection();
      const q = c.query;
      c.query = async (sql, p) => {
        if ((releaseThrows && /RELEASE_LOCK/.test(sql)) || (getThrows && /GET_LOCK/.test(sql))) throw Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
        return q(sql, p);
      };
      return c;
    };
    w.db = pool;
  } else {
    w.db = w.pool();
  }
  w.writes = writes;
  return w;
}

let fetchMock;
beforeEach(() => {
  fetchMock = jest.fn(async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }),
  }));
  global.fetch = fetchMock;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('REGRESSION — the lock pair runs on one session (the pre-T5 pool-level bug)', () => {
  test('after a refresh through a POOL handle no session still holds the lock, and every lock statement ran on one session', async () => {
    const w = world();
    await oauthService.refreshTokens(w.db, ID);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(w.writes).toHaveLength(1);                       // the token write happened
    expect(w.held()).toEqual({});                           // nothing left behind on an idle session
    const sessions = new Set(lockSteps(w.log).map(([session]) => session));
    expect(sessions.size).toBe(1);
  });

  test('two refreshes in a row leave nothing behind either', async () => {
    const w = world();
    await oauthService.refreshTokens(w.db, ID);
    await oauthService.refreshTokens(w.db, ID);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(w.held()).toEqual({});
  });
});

describe('the name: one take of the per-database name (T5, T5b)', () => {
  test('success: one GET and one RELEASE on the pinned connection, body on the pool; the connection goes back', async () => {
    const w = world();
    await oauthService.refreshTokens(w.db, ID);
    expect(lockSteps(w.log)).toEqual([
      ['conn#1', 'GET', 'suffixed', BASE],
      ['conn#1', 'RELEASE', 'suffixed', BASE],
    ]);
    expect(w.log.filter(([, sql]) => /_LOCK\(/.test(sql)).map(([, sql, params]) => [sql, params])).toEqual([
      [dbLock.getLockSql('lockAcquired'), [BASE, BASE, BASE, 10]],
      [dbLock.RELEASE_SQL, [BASE, BASE, BASE]],
    ]);
    // Only the lock statements moved: the reads, the write and the POST stay on the handle.
    expect(w.log.filter(([s]) => s === 'conn#1').every(([, sql]) => /_LOCK\(/.test(sql))).toBe(true);
    expect(w.writes.every(([session]) => session.startsWith('pool#'))).toBe(true);
    expect([w.state.pinned, w.state.released, w.state.destroyed]).toEqual([1, 1, 0]);
  });

  test('a BARE name held elsewhere on the server blocks nothing and is not touched: refreshed', async () => {
    const w = world();
    w.holdElsewhere(BASE);
    await expect(oauthService.refreshTokens(w.db, ID)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(w.held()).toEqual({ [BASE]: 'elsewhere' });
    expect(lockSteps(w.log)).toEqual([['conn#1', 'GET', 'suffixed', BASE], ['conn#1', 'RELEASE', 'suffixed', BASE]]);
  });

  test('busy, but the holder refreshed meanwhile → resolves, as before', async () => {
    const fresh = credRow({ access_token: encrypt('access-x'), access_token_expires_at: new Date(Date.now() + 3600e3) });
    const w = world({ row: fresh });   // refreshTokens reads the row only after the lock answer
    w.holdElsewhere(w.suffixed(BASE));
    await expect(oauthService.refreshTokens(w.db, ID)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the name held by a sibling → the ordinary busy answer, one statement, the connection goes back', async () => {
    const w = world();
    w.holdElsewhere(w.suffixed(BASE));
    await expect(oauthService.refreshTokens(w.db, ID)).rejects.toThrow(`Could not acquire refresh lock for credential ${ID}`);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lockSteps(w.log)).toEqual([['conn#1', 'GET', 'suffixed', BASE]]);
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  test('a body that throws (provider 400) → released, the provider error reaches the caller', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 400, text: async () => '{"error":"invalid_grant"}' }));
    const w = world();
    await expect(oauthService.refreshTokens(w.db, ID)).rejects.toThrow('Token endpoint returned 400');
    expect(lockSteps(w.log).slice(-1)).toEqual([['conn#1', 'RELEASE', 'suffixed', BASE]]);
    expect(w.held()).toEqual({});
  });
});

describe('release failure', () => {
  test('never masks the body\'s error; the pinned connection is destroyed, not pooled', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 400, text: async () => '{"error":"invalid_grant"}' }));
    const w = world({ releaseThrows: true });
    await expect(oauthService.refreshTokens(w.db, ID)).rejects.toThrow('Token endpoint returned 400');
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
    expect(w.held()).toEqual({});                           // closing the session freed its locks
  });

  // T5b: a GET_LOCK that throws may have been applied on a live session.
  test('a GET_LOCK that throws (dbLockMayBeHeld) → no refresh, the error surfaces, the pinned connection is destroyed', async () => {
    const w = world({ getThrows: true });
    const err = await oauthService.refreshTokens(w.db, ID).catch((e) => e);
    expect([err.message, err.dbLockMayBeHeld]).toEqual(['Connection lost', true]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect([w.state.pinned, w.state.released, w.state.destroyed]).toEqual([1, 0, 1]);
  });

  test('after a successful refresh the refresh still succeeds; the connection is destroyed', async () => {
    const w = world({ releaseThrows: true });
    await expect(oauthService.refreshTokens(w.db, ID)).resolves.toBeUndefined();
    expect(w.writes).toHaveLength(1);
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
  });
});

describe('a RELEASE answering other than 1 (T5 review) — the release-failure policy', () => {
  test.each([
    ['the name another session\'s (0)', (w) => w.lose(w.suffixed(BASE), 'elsewhere')],
    ['the name gone (NULL)', (w) => w.lose(w.suffixed(BASE))],
  ])('%s → the refresh succeeds, the pinned connection is destroyed', async (_l, lose) => {
    const w = world();
    fetchMock.mockImplementation(async () => {
      lose(w);
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'access-1', expires_in: 3600 }) };
    });
    await expect(oauthService.refreshTokens(w.db, ID)).resolves.toBeUndefined();
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`[oauth] RELEASE_LOCK(${BASE}) failed — discarding the connection`), expect.any(String));
  });
});

describe('the provider POST is bounded (T5 review)', () => {
  // A server that takes the request and never answers — or answers the
  // headers and then never finishes the body.
  let server; let url; const sockets = new Set();
  const { timing, PROVIDER_POST_TIMEOUT_MS } = oauthService._internals;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/trickle') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"access'); }
      // '/silent': nothing at all
    });
    server.on('connection', (sk) => { sockets.add(sk); sk.on('close', () => sockets.delete(sk)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    for (const sk of sockets) sk.destroy();
    await new Promise((r) => server.close(r));
  });
  beforeEach(() => { global.fetch = REAL_FETCH; timing.providerPostMs = 150; });
  afterEach(() => { timing.providerPostMs = PROVIDER_POST_TIMEOUT_MS; });

  const rowFor = (path, over = {}) => credRow({
    config: JSON.stringify({ token_url: `${url}${path}`, revoke_url: `${url}${path}`, client_id: 'cid' }), ...over,
  });
  const failureWrites = (w) => w.writes.filter(([, s]) => /refresh_failure_count = refresh_failure_count \+ 1/.test(s));

  test('the bound is 30 s, one named constant', () => {
    expect(PROVIDER_POST_TIMEOUT_MS).toBe(30000);
  });

  test.each([['/silent'], ['/trickle']])('refresh, %s: a timeout fails like a network error — counted, lock released, connection back', async (path) => {
    const w = world({ row: rowFor(path) });
    const t0 = Date.now();
    const err = await oauthService.refreshTokens(w.db, ID).catch((e) => e);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect([err.message, err.code, err.cause && err.cause.name]).toEqual(['Token endpoint did not answer within 150 ms', 'ETIMEDOUT', 'TimeoutError']);
    expect(failureWrites(w)).toHaveLength(1);
    expect(failureWrites(w)[0][2][0]).toBe('Token endpoint did not answer within 150 ms');   // oauth_last_error
    expect(w.held()).toEqual({});
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  test('a network error (nothing listening) takes the same path, unchanged', async () => {
    const dead = http.createServer();
    await new Promise((r) => dead.listen(0, '127.0.0.1', r));
    const port = dead.address().port;
    await new Promise((r) => dead.close(r));
    const w = world({ row: credRow({ config: JSON.stringify({ token_url: `http://127.0.0.1:${port}/token`, client_id: 'cid' }) }) });
    const err = await oauthService.refreshTokens(w.db, ID).catch((e) => e);
    expect([err.name, err.message, err.code]).toEqual(['TypeError', 'fetch failed', undefined]);   // not wrapped
    expect(failureWrites(w)).toHaveLength(1);
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  test('the code exchange is bounded too, its error stamped as before', async () => {
    const w = world({ row: rowFor('/silent') });
    await expect(oauthService.exchangeCodeForTokens(w.db, 'state-1', 'code-1', 'https://app.example/cb'))
      .rejects.toThrow('Token endpoint did not answer within 150 ms');
    expect(w.writes.map(([, s, p]) => [/oauth_last_error = \?/.test(s), p[0]])).toEqual([[true, 'Token endpoint did not answer within 150 ms']]);
  });

  test('revoke is bounded too: the timeout is its provider error, the tokens are still cleared', async () => {
    const w = world({ row: rowFor('/silent', { access_token: encrypt('access-0') }) });
    await expect(oauthService.revokeTokens(w.db, ID))
      .resolves.toEqual({ revokedAtProvider: false, providerError: 'Revoke endpoint did not answer within 150 ms' });
    expect(w.writes.some(([, s]) => /oauth_status = 'revoked'/.test(s))).toBe(true);
  });
});

describe('a single connection handle (no getConnection)', () => {
  test('the lock statements run on it, and oauthService neither releases nor destroys it', async () => {
    const w = world();
    const conn = w.connection('tx#1');
    let released = 0;
    conn.release = () => { released++; };
    await oauthService.refreshTokens(conn, ID);
    expect(lockSteps(w.log)).toEqual([['tx#1', 'GET', 'suffixed', BASE], ['tx#1', 'RELEASE', 'suffixed', BASE]]);
    expect(released).toBe(0);
    expect(w.held()).toEqual({});
  });
});
