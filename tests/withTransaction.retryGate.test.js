// tests/withTransaction.retryGate.test.js
//
/**
 * lib/withTransaction.js — the retry GATE, over a fake pool and connection (no
 * driver): the helper re-runs the whole callback exactly once on a transient
 * error, and NEVER once commit was attempted. lib/requestIdempotency.js's
 * kept-claim rule (S6d-3) leans on exactly that: a transient at COMMIT surfaces
 * as the ORIGINAL coded error — not a second run — so the claim is kept.
 *   - commit throws ECONNRESET → fn ran once, the original error surfaces;
 *   - fn throws ECONNRESET before commit → fn runs twice (the retry);
 *   - closed-state at beginTransaction → retried once;
 *   - `retries: 0` → never retried, even before commit;
 *   - an ordinary error before commit → never retried.
 * Added at S6d-3 (review r2): the gate had no unit test of its own.
 */
'use strict';

const { withTransaction } = require('../lib/withTransaction');

const coded = (code) => Object.assign(new Error(code), { code, fatal: true });
const closed = () => Object.assign(new Error("Can't add new command when connection is in closed state"), { fatal: true });

/** A pool whose connections run a script: each key names what the next call of that method does. */
function fakePool(script = {}) {
  const log = [];
  const conn = {
    async beginTransaction() { log.push('begin'); const s = script.begin && script.begin.shift(); if (s) throw s; },
    async commit() { log.push('commit'); const s = script.commit && script.commit.shift(); if (s) throw s; },
    async rollback() { log.push('rollback'); },
    release() { log.push('release'); },
    destroy() { log.push('destroy'); },
  };
  return { log, getConnection: async () => { log.push('acquire'); return conn; } };
}

beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => jest.restoreAllMocks());

test('a transient at COMMIT: fn ran ONCE and the ORIGINAL coded error surfaces — never a second run (the kept-claim rule depends on this)', async () => {
  const lost = coded('ECONNRESET');
  const pool = fakePool({ commit: [lost] });
  const fn = jest.fn(async () => 'written');
  await expect(withTransaction(pool, fn)).rejects.toBe(lost);
  expect(fn).toHaveBeenCalledTimes(1);
  expect(pool.log.filter((x) => x === 'begin')).toHaveLength(1);
});

test('a transient BEFORE commit: the whole callback runs again, once; the second run commits', async () => {
  const pool = fakePool();
  let n = 0;
  const fn = jest.fn(async () => { n++; if (n === 1) throw coded('ECONNRESET'); return 'ok'; });
  await expect(withTransaction(pool, fn)).resolves.toBe('ok');
  expect(fn).toHaveBeenCalledTimes(2);
  expect(pool.log.filter((x) => x === 'commit')).toHaveLength(1);
});

test('a transient on the SECOND attempt before commit surfaces as that error; fn ran exactly twice', async () => {
  const pool = fakePool();
  const second = coded('PROTOCOL_CONNECTION_LOST');
  let n = 0;
  const fn = jest.fn(async () => { n++; throw n === 1 ? coded('EPIPE') : second; });
  await expect(withTransaction(pool, fn)).rejects.toBe(second);
  expect(fn).toHaveBeenCalledTimes(2);
});

test('the closed-state error at beginTransaction (a dead pooled connection) is retried once', async () => {
  const pool = fakePool({ begin: [closed()] });
  const fn = jest.fn(async () => 'ok');
  await expect(withTransaction(pool, fn)).resolves.toBe('ok');
  expect(fn).toHaveBeenCalledTimes(1);
  expect(pool.log.filter((x) => x === 'acquire')).toHaveLength(2);
});

test('retries: 0 never retries, even on a transient before commit', async () => {
  const pool = fakePool();
  const e = coded('ECONNRESET');
  const fn = jest.fn(async () => { throw e; });
  await expect(withTransaction(pool, fn, { retries: 0 })).rejects.toBe(e);
  expect(fn).toHaveBeenCalledTimes(1);
});

test('an ordinary error before commit is never retried and surfaces as is; the transaction rolled back', async () => {
  const pool = fakePool();
  const e = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
  const fn = jest.fn(async () => { throw e; });
  await expect(withTransaction(pool, fn)).rejects.toBe(e);
  expect(fn).toHaveBeenCalledTimes(1);
  expect(pool.log).toContain('rollback');
});
