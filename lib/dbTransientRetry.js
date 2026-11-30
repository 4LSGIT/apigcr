// lib/dbTransientRetry.js
//
// The ONE place that decides whether a statement that died on a dead pooled
// socket may be re-run (startup/db.js's pool.query / pool.execute wrapper),
// and which connection-loss errors mean "the write MAY have committed" for
// lib/requestIdempotency.js's claim release. Dependency-free, so it is
// unit-testable without opening a pool (tests/dbTransientRetry.test.js).
//
// TWO KINDS OF DEAD SOCKET
//   never written   mysql2's Connection._addCommandClosedState rejects the
//                   command BEFORE it reaches a socket ("Can't add new command
//                   when connection is in closed state", fatal:true, NO code);
//                   and a CONNECT-phase timeout (_handleTimeoutError: code
//                   ETIMEDOUT with syscall 'connect' — the socket never opened;
//                   seen in production as alert 152, "boot: connect ETIMEDOUT",
//                   services/fieldDefReconciler.js). The server never saw the
//                   statement: re-running anything is safe (S6d-3 review).
//   maybe written   EPIPE / ECONNRESET / ETIMEDOUT / PROTOCOL_CONNECTION_LOST /
//                   PROTOCOL_SEQUENCE_TIMEOUT can strike AFTER the statement
//                   went out and the server applied it — the acknowledgement
//                   was lost, not the write. Re-running a READ is still safe
//                   (same rows, or an error). Re-running a WRITE is not: an
//                   INSERT whose ack was lost runs twice and makes two rows
//                   (found by Casey v2 S6d-2, 2026-11-30: the idempotency
//                   claim had been released on the same errors, so a card's
//                   retry could double a create as well).
//
// THE RULE (S6d-3): retry when the error is transient AND (the statement was
// never sent — closed state, connect timeout — OR the statement is a read). A write
// that MAY have committed is never re-run; the caller sees the error and
// decides — lib/requestIdempotency.js keeps its claim on exactly these codes
// (isAmbiguousWriteError), so a repeat of the key reads 409 in_flight → unknown
// ("check the record, do not retry") instead of writing twice.
//
// lib/withTransaction.js keeps its own copy of the TRANSIENT set on purpose
// (its header: self-contained, never retries once commit was attempted) — the
// same facts, the transaction path's own guard.
'use strict';

// err.code values a dead pooled socket produces. One such error carries NO
// code (the closed-state one) — see isClosedStateError.
const TRANSIENT_CODES = Object.freeze(new Set([
  'EPIPE', 'ECONNRESET', 'ETIMEDOUT',
  'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT',
]));

/** mysql2's "connection already closed" rejection: the command never reached a socket. */
function isClosedStateError(err) {
  return !!err && err.fatal === true && /closed state/.test(String(err.message || ''));
}

/** A connect-phase failure (mysql2 sets syscall 'connect' on its connect timeout; node on a refused connect): no socket, nothing sent. */
function isConnectPhaseError(err) {
  return !!err && err.syscall === 'connect';
}

/** A dead-socket error for which the statement was NEVER sent: re-running anything is safe. */
function isNeverSentError(err) {
  return isClosedStateError(err) || (isConnectPhaseError(err) && (TRANSIENT_CODES.has(err.code) || err.code === 'ECONNREFUSED'));
}

/** Any dead-socket error: a coded transient, the codeless closed-state one, or a connect-phase failure. */
function isTransient(err) {
  if (!err) return false;
  if (TRANSIENT_CODES.has(err.code)) return true;
  return isNeverSentError(err);
}

/**
 * A connection-loss error that may have followed a write the server applied:
 * a coded transient on an OPEN connection — never one whose statement was
 * never sent. What lib/requestIdempotency.js keeps a create's claim on.
 */
function isAmbiguousWriteError(err) {
  return !!err && TRANSIENT_CODES.has(err.code) && !isNeverSentError(err);
}

// The first keyword of a statement that only reads. SET SESSION / USE change
// no data either. Comments (`/* s6c:who */ SELECT …`) are skipped first — but
// NOT MySQL's executable `/*! … */` comments, which run as code (review r1).
const READ_RE = /^\s*(?:\/\*(?!!)[\s\S]*?\*\/\s*|--[^\n]*\n\s*|#[^\n]*\n\s*)*(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|SET|USE)\b/i;

/** `sql` as mysql2 takes it: a string, or an options object with `sql`. */
function sqlText(arg) {
  if (typeof arg === 'string') return arg;
  if (arg && typeof arg === 'object' && typeof arg.sql === 'string') return arg.sql;
  return '';
}

/** Does this statement only read? A statement we cannot classify is treated as a WRITE (fail closed: not retried). */
function isReadStatement(arg) {
  return READ_RE.test(sqlText(arg));
}

/**
 * May the pool re-run `sql` once after `err`? Transient AND (never sent OR a read).
 * → { retry: bool, reason: 'never-sent' | 'read' | 'ambiguous-write' | 'not-transient' }
 */
function retryDecision(err, sql) {
  if (!isTransient(err)) return { retry: false, reason: 'not-transient' };
  if (isNeverSentError(err)) return { retry: true, reason: 'never-sent' };
  if (isReadStatement(sql)) return { retry: true, reason: 'read' };
  return { retry: false, reason: 'ambiguous-write' };
}

module.exports = { TRANSIENT_CODES, isTransient, isClosedStateError, isConnectPhaseError, isNeverSentError, isAmbiguousWriteError, isReadStatement, retryDecision, sqlText };
