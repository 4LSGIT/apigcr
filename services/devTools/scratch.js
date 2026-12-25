// services/devTools/scratch.js
//
// MCP OAuth P1c-2 — the bodies of PUT and DELETE /api/scratch/:ns/:k, as
// functions (ref/MCP_OAUTH_DESIGN.md §5 "How the dev tools run", §12 P1c-2).
// routes/api.scratch.js calls them for a session key and is their only
// caller today; they take a connection as a caller too, for the developer
// tools of a connected AI app, which do not exist yet. One code path: the
// name rule, the value rule, the statement, the readonly_query_log row and
// the answer are these.
//
// A CONNECTION's log row is written BEFORE the key is stored or deleted, and
// nothing is changed without it (queryLog.begin → 503 NOT_LOGGED); a session
// key's is written beside the answer, as ever.
//
// Each returns { status, body } — what the route sends as-is — and never
// throws for anything a caller can cause. Neither judges whether the caller
// MAY write scratch: that is decided before the call (the route's
// requireKeyScope('scratch'); a connection's level).
//
// Table-escape protection, as the route had it: every statement is a fixed
// string with the table name written in; ns, k, v and meta are bound `?`
// values, never interpolated.
//
// The namespace-wide wipe (DELETE /api/scratch/:ns?confirm=1) is not here: it
// stays the route's, a session key's alone.
'use strict';

const queryLog = require('./queryLog');

const NS_K_RE = /^[a-zA-Z0-9_\-]{1,64}$/;
const LOG_TAG = '[api.scratch] log insert failed:';

const named = (ns, k) => typeof ns === 'string' && typeof k === 'string' && NS_K_RE.test(ns) && NS_K_RE.test(k);

/**
 * Upsert one key.
 *   db      the tenant's read-write handle
 *   caller  { apiKeyId } | { grantId, userId } (services/devTools/queryLog.js callerOf)
 *   client  { ip, userAgent } for the log row
 *   ns, k   the key; v, meta the value (v a string, number, boolean or null; meta any JSON)
 * → { status: 200, body: { ok, ns, k, created, affectedRows } } | { status: 400, body: { error, code? } }
 */
async function put({ db, caller, client, ns, k, v, meta }) {
  queryLog.callerOf(caller);   // a caller that is neither shape is the calling code's fault: thrown before anything is written
  const started = Date.now();
  const log = (fields) => queryLog.note(LOG_TAG, db, caller, client, fields);

  if (!named(ns, k)) {
    log({
      sql_text: 'UPSERT rw_scratch', params_json: { ns, k },
      status: 'rejected_invalid_ns_or_k', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: 'ns and k must match [A-Za-z0-9_-]{1,64}' } };
  }

  // Reject objects/arrays for v — they'd coerce to "[object Object]" or
  // "1,2,3" via String(). Caller must JSON.stringify themselves so the
  // storage shape is explicit at the call site. Strings/numbers/booleans
  // pass through (String() coerces cleanly); null/undefined → NULL row.
  if (v !== undefined && v !== null && typeof v === 'object') {
    log({
      sql_text: 'UPSERT rw_scratch', params_json: { ns, k },
      status: 'rejected_v_not_string', duration_ms: Date.now() - started,
    });
    return {
      status: 400,
      body: {
        error: 'v must be a string, number, boolean, or null. ' +
               'To store an object or array, JSON.stringify it first.',
      },
    };
  }

  let metaJson = null;
  if (meta !== undefined && meta !== null) {
    try { metaJson = JSON.stringify(meta); }
    catch {
      return { status: 400, body: { error: 'meta must be JSON-serializable' } };
    }
  }
  const vStr = v == null ? null : String(v);

  // A connection's row first, and nothing stored without it (queryLog.begin); a session key's beside the answer, as ever.
  const entry = await queryLog.begin(LOG_TAG, db, caller, client, {
    sql_text: 'INSERT … ON DUPLICATE KEY UPDATE rw_scratch',
    params_json: { ns, k, v_length: vStr?.length ?? null, has_meta: !!metaJson },
  });
  if (!entry.ok) return entry.refusal;

  try {
    const [r] = await db.query(
      `INSERT INTO rw_scratch (ns, k, v, meta)
            VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
            v    = VALUES(v),
            meta = VALUES(meta)`,
      [ns, k, vStr, metaJson]
    );

    // mysql2 affectedRows: 1 = INSERT, 2 = UPDATE, 0 = no change
    const created = r.affectedRows === 1;

    const closed = entry.end({
      row_count: r.affectedRows, duration_ms: Date.now() - started,
      status: 'success',
    });
    if (closed) await closed;

    return { status: 200, body: { ok: true, ns, k, created, affectedRows: r.affectedRows } };
  } catch (err) {
    const closed = entry.end({
      params_json: { ns, k },
      duration_ms: Date.now() - started,
      status: 'error', error_text: err.message,
    });
    if (closed) await closed;
    return { status: 400, body: { error: err.message, code: err.code || null } };
  }
}

/**
 * Delete one key. Arguments as put(), without a value.
 * → { status: 200, body: { ok, deleted } } | { status: 400, body: { error, code? } }
 */
async function remove({ db, caller, client, ns, k }) {
  queryLog.callerOf(caller);
  const started = Date.now();
  const log = (fields) => queryLog.note(LOG_TAG, db, caller, client, fields);

  if (!named(ns, k)) {
    log({
      sql_text: 'DELETE rw_scratch (one)', params_json: { ns, k },
      status: 'rejected_invalid_ns_or_k', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: 'ns and k must match [A-Za-z0-9_-]{1,64}' } };
  }

  const entry = await queryLog.begin(LOG_TAG, db, caller, client, { sql_text: 'DELETE FROM rw_scratch WHERE ns=? AND k=?', params_json: { ns, k } });
  if (!entry.ok) return entry.refusal;

  try {
    const [r] = await db.query(
      `DELETE FROM rw_scratch WHERE ns = ? AND k = ?`,
      [ns, k]
    );
    const closed = entry.end({
      row_count: r.affectedRows, duration_ms: Date.now() - started,
      status: 'success',
    });
    if (closed) await closed;
    return { status: 200, body: { ok: true, deleted: r.affectedRows } };
  } catch (err) {
    const closed = entry.end({
      duration_ms: Date.now() - started,
      status: 'error', error_text: err.message,
    });
    if (closed) await closed;
    return { status: 400, body: { error: err.message, code: err.code || null } };
  }
}

module.exports = { NS_K_RE, LOG_TAG, put, remove };
