// tests/dbTransientRetry.test.js
//
/**
 * lib/dbTransientRetry.js — the pool's dead-socket retry decision (what
 * startup/db.js's pool.query / pool.execute wrapper asks), and the
 * ambiguous-write predicate lib/requestIdempotency.js keeps a create's claim on.
 *
 * WHY THIS TEST EXISTS
 *   1. The retry set is keyed on err.code. mysql2 has exactly ONE dead-socket
 *      error that carries no code: Connection._addCommandClosedState throws a
 *      bare `new Error("Can't add new command when connection is in closed
 *      state")` with only `fatal = true` set. `TRANSIENT.has(undefined)` is
 *      false, so for a long time that error was NOT retried — it killed a
 *      documents_sync job after 132 seconds on 2026-08-26. Retrying it is
 *      unambiguously safe: the command is rejected BEFORE being written.
 *   2. The coded socket errors (EPIPE, ECONNRESET, …) can strike AFTER a
 *      statement went out and the server applied it. Re-running a READ is
 *      still safe; re-running a WRITE makes two rows (Casey v2 S6d-2 found the
 *      idempotency claim released on the same errors; S6d-3 fixed both sides:
 *      the pool re-runs only reads after a coded error, and the claim is kept).
 *
 * The module is imported for real (it is dependency-free). startup/db.js
 * itself opens a pool at load, so its USE of the module is pinned at the
 * source here and its loading by tests/moduleLoad.smoke.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const T = require('../lib/dbTransientRetry');

/** Exactly what mysql2 lib/base/connection.js _addCommandClosedState builds. */
function mysql2ClosedStateError() {
  const err = new Error("Can't add new command when connection is in closed state");
  err.fatal = true;                 // and NO err.code — that is the whole problem
  return err;
}
const coded = (code) => Object.assign(new Error(code), { code });

const connectTimeout = () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect', fatal: true });   // mysql2 _handleTimeoutError

describe('isTransient / isClosedStateError / isAmbiguousWriteError', () => {
  test('a CONNECT-phase timeout (ETIMEDOUT, syscall connect) is transient and NEVER-SENT, not an ambiguous write — the socket never opened (review r1)', () => {
    const err = connectTimeout();
    expect(T.isTransient(err)).toBe(true);
    expect(T.isConnectPhaseError(err)).toBe(true);
    expect(T.isNeverSentError(err)).toBe(true);
    expect(T.isAmbiguousWriteError(err)).toBe(false);
    // a refused connect is never-sent too; an ETIMEDOUT on an OPEN socket (no syscall, or 'read') is ambiguous
    expect(T.isNeverSentError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' }))).toBe(true);
    expect(T.isAmbiguousWriteError(Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' }))).toBe(true);
    expect(T.isAmbiguousWriteError(coded('ETIMEDOUT'))).toBe(true);
    // the connect branch is narrowed to the socket codes: a connect-phase ENOENT / EACCES is an ordinary error, not transient
    for (const code of ['ENOENT', 'EACCES', 'EHOSTUNREACH']) {
      const e = Object.assign(new Error(`connect ${code}`), { code, syscall: 'connect' });
      expect([code, T.isTransient(e), T.isNeverSentError(e)]).toEqual([code, false, false]);
    }
  });

  test('the codeless mysql2 closed-state error IS transient, is the closed-state kind, and is NOT an ambiguous write (never sent)', () => {
    const err = mysql2ClosedStateError();
    expect(err.code).toBeUndefined();
    expect(T.isTransient(err)).toBe(true);
    expect(T.isClosedStateError(err)).toBe(true);
    expect(T.isAmbiguousWriteError(err)).toBe(false);
  });

  test('the five coded socket errors are transient AND ambiguous writes (the server may have applied the statement)', () => {
    for (const code of ['EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT']) {
      expect([code, T.isTransient(coded(code))]).toEqual([code, true]);
      expect([code, T.isAmbiguousWriteError(coded(code))]).toEqual([code, true]);
      expect([code, T.isClosedStateError(coded(code))]).toEqual([code, false]);
    }
    expect([...T.TRANSIENT_CODES].sort()).toEqual(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT']);
  });

  test('an ordinary application error, a refusal, a duplicate key and a lock timeout are none of these', () => {
    for (const err of [new Error('contact_id is required'), coded('ER_DUP_ENTRY'), coded('ER_LOCK_WAIT_TIMEOUT'),
      Object.assign(new Error('This phone line is inactive'), { status: 409 }), Object.assign(new Error('db down'), { status: 503 }), null, undefined]) {
      expect(T.isTransient(err)).toBe(false);
      expect(T.isAmbiguousWriteError(err)).toBe(false);
      expect(T.isClosedStateError(err)).toBe(false);
    }
  });

  test('the message alone is not enough — fatal must also be set (an application error quoting the phrase cannot smuggle itself in)', () => {
    const err = new Error("Can't add new command when connection is in closed state");
    expect(T.isTransient(err)).toBe(false);
    expect(T.isClosedStateError(err)).toBe(false);
  });
});

describe('isReadStatement', () => {
  test.each([
    ['SELECT 1', true], ['  select * from users', true], ['SHOW TABLES', true], ['DESCRIBE users', true], ['DESC users', true],
    ['EXPLAIN SELECT 1', true], ["SET SESSION sql_mode = ''", true], ['USE yc', true],
    ['/* s6c:who */ SELECT CURRENT_USER()', true], ['-- note\nSELECT 1', true], ['# note\nSHOW TABLES', true],
    ['/*!INSERT INTO t VALUES (1)*/ SELECT 1', false],   // an executable comment runs as code: not a read
    [{ sql: 'SELECT 1', timeout: 1000 }, true],
    ['INSERT INTO scheduled_jobs (type) VALUES (?)', false], ['UPDATE users SET x = 1', false], ['DELETE FROM t', false],
    ['REPLACE INTO t VALUES (1)', false], ['CREATE TABLE t (id int)', false], ['DROP TABLE t', false], ['ALTER TABLE t ADD c int', false],
    ['CALL p()', false], ['SELECTED', false], ['', false], [null, false], [undefined, false], [{ timeout: 1 }, false], [{ sql: 42 }, false],
  ])('%p → %p (anything not clearly a read is a write)', (sql, read) => {
    expect(T.isReadStatement(sql)).toBe(read);
  });
});

describe('retryDecision — transient AND (never written OR a read)', () => {
  const write = 'INSERT INTO scheduled_jobs (type, status) VALUES (?, ?)';
  test('a never-sent error (closed state, a connect-phase timeout) retries ANY statement, a write included', () => {
    expect(T.retryDecision(mysql2ClosedStateError(), write)).toEqual({ retry: true, reason: 'never-sent' });
    expect(T.retryDecision(mysql2ClosedStateError(), 'SELECT 1')).toEqual({ retry: true, reason: 'never-sent' });
    expect(T.retryDecision(connectTimeout(), write)).toEqual({ retry: true, reason: 'never-sent' });
  });
  test('a coded socket error retries a READ only; a WRITE is handed back as the error', () => {
    for (const code of [...T.TRANSIENT_CODES]) {
      expect(T.retryDecision(coded(code), '/* x */ SELECT id FROM users')).toEqual({ retry: true, reason: 'read' });
      expect(T.retryDecision(coded(code), { sql: 'SHOW TABLES' })).toEqual({ retry: true, reason: 'read' });
      expect(T.retryDecision(coded(code), write)).toEqual({ retry: false, reason: 'ambiguous-write' });
      expect(T.retryDecision(coded(code), 'UPDATE t SET x = 1')).toEqual({ retry: false, reason: 'ambiguous-write' });
      expect(T.retryDecision(coded(code), undefined)).toEqual({ retry: false, reason: 'ambiguous-write' });   // unclassifiable = write
    }
  });
  test('an ordinary error is never retried', () => {
    expect(T.retryDecision(coded('ER_DUP_ENTRY'), 'SELECT 1')).toEqual({ retry: false, reason: 'not-transient' });
    expect(T.retryDecision(new Error('boom'), write)).toEqual({ retry: false, reason: 'not-transient' });
    expect(T.retryDecision(null, 'SELECT 1')).toEqual({ retry: false, reason: 'not-transient' });
  });
});

// T8b: the wrapper moved, with the pool it wraps, from startup/db.js to lib/dbPoolFactory.js's buildMain
describe('lib/dbPoolFactory.js buildMain uses the module (source pin — startup/db.js opens a pool at load)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'dbPoolFactory.js'), 'utf8');
  test('the wrapper asks retryDecision with the statement, re-runs only on retry:true, and declares no TRANSIENT set of its own', () => {
    expect(src).toContain("const { retryDecision } = require('./dbTransientRetry');");
    expect(fs.readFileSync(path.join(__dirname, '..', 'startup', 'db.js'), 'utf8')).toContain('const promisePool = buildMain({');
    expect(src).toContain('const d = retryDecision(err, args[0]);');
    expect(src).toContain('if (d.retry) {');
    expect(src).not.toMatch(/const TRANSIENT = new Set/);
    expect(src).not.toMatch(/function isTransient\(/);
    // both pool entry points go through the one decision
    expect((src.match(/return retryOnce\((rawQuery|rawExecute), args, err\);/g) || []).length).toBe(2);
  });
});

describe('lib/withTransaction.js uses the same predicate (source pin + behaviour)', () => {
  const wt = require('../lib/withTransaction');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'withTransaction.js'), 'utf8');
  test('it imports isTransient from the module and declares no set of its own; the export IS the module\'s function', () => {
    expect(src).toContain('const { isTransient } = require("./dbTransientRetry");');
    expect(src).not.toMatch(/const TRANSIENT = new Set/);
    expect(wt.isTransient).toBe(T.isTransient);
    for (const err of [mysql2ClosedStateError(), coded('ECONNRESET'), connectTimeout()]) expect(wt.isTransient(err)).toBe(true);
    expect(wt.isTransient(new Error('contact_id is required'))).toBe(false);
  });
});
