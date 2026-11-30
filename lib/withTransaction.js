// lib/withTransaction.js
//
// Run a function inside a DB transaction with guarded cleanup.
//
// Why this exists: rollback()/release() on a connection whose socket has died
// throw ("Can't add new command when connection is in closed state"). Left
// unguarded that becomes an unhandled promise rejection. This wraps acquire ->
// begin -> fn -> commit -> release so a dropped connection can never escape as
// an unhandled rejection, and retries exactly once for the narrow "dead pooled
// connection handed out" race — the WHOLE callback, and only BEFORE commit was
// attempted, which is what makes re-running it safe (the transaction rolled
// back). The pool-level wrapper in startup/db.js re-runs only reads and
// never-sent statements, for the same reason seen from the other side
// (lib/dbTransientRetry.js, S6d-3).
//
// Usage:
//   const result = await withTransaction(db, async (conn) => {
//     await conn.query("UPDATE ...", [...]);
//     const [rows] = await conn.query("SELECT ...");
//     return rows;
//   });
//
// `db` is the promise pool exported from startup/db.js. The callback receives a
// promise-wrapped pooled connection and must run all its work on that `conn`.
//
// NOTE: the helper retries the ENTIRE callback once on a transient, PRE-commit
// failure. That is only safe when the callback has no non-DB side effects
// (email/SMS send, external HTTP, file write) before the failure point, since a
// retry would re-fire them. For callbacks that must perform such side effects
// inside the transaction body, pass { retries: 0 } to disable the auto-retry
// (guarded cleanup still applies). Prefer keeping side effects out of the
// transaction (post-commit) where possible.

// The dead-socket predicate is lib/dbTransientRetry.js's (S6d-3: one set for the
// pool wrapper, this helper and lib/requestIdempotency.js — it used to be
// declared three times). One of mysql2's dead-socket errors carries NO err.code:
// Connection._addCommandClosedState throws a bare "Can't add new command when
// connection is in closed state" with err.fatal = true — the module sees it.
// Retrying it here is safe for the same reason it is safe on the pool: the
// command never reached a socket. The !commitAttempted guard below still applies.
const { isTransient } = require("./dbTransientRetry");

async function withTransaction(db, fn, { retries = 1 } = {}) {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let conn;
    let commitAttempted = false;
    try {
      conn = await db.getConnection();
      await conn.beginTransaction();
      const result = await fn(conn);
      commitAttempted = true;
      await conn.commit();
      // Release errors AFTER a successful commit must not fail the operation --
      // the data is already committed. Swallow and drop the connection.
      try { conn.release(); } catch (_) { try { conn.destroy(); } catch (_) {} }
      return result;
    } catch (err) {
      // Guarded cleanup. If rollback throws (dead socket), destroy the poisoned
      // connection so the pool evicts it instead of handing it out again.
      if (conn) {
        try {
          await conn.rollback();
          conn.release();
        } catch (cleanupErr) {
          console.warn(`[withTransaction] cleanup failed (${cleanupErr.code || cleanupErr.message}); destroying connection`);
          try { conn.destroy(); } catch (_) {}
        }
      }
      // Retry ONLY the dead-conn-on-borrow race, and ONLY when the failure
      // happened before we attempted commit. Never retry once commit was
      // attempted -- a dropped ack after a server-side commit would double-apply.
      if (isTransient(err) && !commitAttempted && attempt < retries) {
        attempt++;
        console.warn(`[withTransaction] transient ${err.code || "closed-state"} — retry ${attempt}/${retries}`);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Run `run` (a whole `withTransaction` call) and re-run it ONCE when it fails
 * with ER_LOCK_DEADLOCK — InnoDB rolled the victim's transaction back whole,
 * so a pure-DB span can simply start again. Deliberately NOT inside
 * withTransaction: a deadlock is not a dead connection, and only a caller that
 * has read its span and knows nothing external runs inside it may opt in
 * (CLAUDE.md, Transactions). The consent-bearing contact saves use it
 * (YisraMail P1-fix, ref/YISRAMAIL_DESIGN.md §4.4): a locking read of a
 * comm_consent_state row that does not exist yet is a GAP lock, and two
 * writers holding one gap that both insert their seed row deadlock.
 * The second failure, deadlock or not, is the caller's.
 */
async function retryOnDeadlock(run) {
  try {
    return await run();
  } catch (err) {
    if (!err || err.code !== 'ER_LOCK_DEADLOCK') throw err;
    console.warn('[withTransaction] deadlock — re-running the span once');
    return run();
  }
}

module.exports = { withTransaction, isTransient, retryOnDeadlock };