// services/devTools/readonlySql.js
//
// MCP OAuth P1c-2b — the body of POST /api/readonly/sql, as a function
// (ref/MCP_OAUTH_DESIGN.md §5 "How the dev tools run", §12 P1c-2b): one
// read-only statement, checked as it will run, on the read-only pool it is
// handed, capped, timed and logged. routes/api.readonly.js calls it for a
// session key; routes/mcp.js calls it for a connection (grantSql — the
// developer level's readonly_sql, a level not offered yet). One code path:
// every check, the upkeep of the read-only account, the answer and the
// readonly_query_log row are these. The one difference between the callers is
// WHEN the row of a statement that runs is written (queryLog.begin): a
// connection's first — it is not run unlogged, and answers 503 NOT_LOGGED when
// the row cannot be written; a session key's beside the answer, as ever.
//
// WHAT IT IS HANDED, AND DECIDES NOTHING ABOUT:
//   db         the tenant's read-write handle: the log row, and the upkeep of
//              the read-only account's grants (lib/roGrants.reconcileSoon)
//   roDb       () => that SAME tenant's read-only pool. A function, called
//              once and only for a statement that passed every check, inside
//              the guarded span — a pool that cannot be had is that request's
//              400 and its log row, as the route always answered, and a
//              refused statement asks for no pool. Whose pools they are is
//              the caller's to get right (the route's edge names the tenant;
//              nothing under services/devTools/ knows one).
//   caller     { apiKeyId } | { grantId, userId } (queryLog.callerOf)
//   sensitive  true = the caller may read lib/sqlGuard's SENSITIVE tables. A
//              BOOLEAN the caller decides (a key's scope, a connection's
//              level); anything but `true` is no. The SECRET tables refuse
//              every caller. It is also the row's `sensitive_key`.
//   client     { ip, userAgent } for the log row
//
// → { status, body } — what the route sends as-is (503 only for a connection,
// above). It does not throw for
// anything a caller can cause; a caller of neither shape is the calling
// code's fault and is thrown before anything runs.
//
// Safety layers, in order — the route's header lists them; they are here:
// the request's shape (unsafeForm), the values written in (finalText — and
// that text is what every later check reads and what is sent, never `sql` +
// params), read-only by first keyword, no INTO OUTFILE / DUMPFILE, no
// executable comment, the table tiers; then the account's rights as they are
// NOW (freshRights) on the connection, the session's MAX_EXECUTION_TIME, and
// the row cap on the answer.
'use strict';

const { isReadOnlyQuery, hasFileExfilClause, unsafeForm, finalText, executableComment, deniedTable } = require('../../lib/sqlGuard');
const queryLog = require('./queryLog');

const SENSITIVE_SCOPE = 'sql.ro.sensitive';
const LOG_TAG = '[api.readonly] query-log insert failed:';

const DEFAULT_MAX_ROWS  = 5000;
const HARD_MAX_ROWS     = 20000;
const DEFAULT_TIMEOUT   = 30_000;
const HARD_MAX_TIMEOUT  = 120_000;

function clamp(n, min, max, fallback) {
  const x = Number(n);
  if (!Number.isFinite(x)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(x)));
}

/** MySQL's own words (the caller wrote the SQL), without the account it names; the log keeps the original. */
function callerText(err) {
  const s = String(err.message).replace(/ (?:to|for) user '[^']*'(?:@'[^']*')?/g, '');
  return err.errno === 1142 ? `${s} — a table created in the last minute becomes readable shortly; a withheld table never does` : s;
}

/**
 * What a caller without the sensitive tier is told. A session key is told
 * the scope to ask for, as it always was; a connection has no scopes and is
 * told only that the table is not readable on it.
 */
function sensitiveRefusal(who, table) {
  if (who.kind === 'key') {
    return {
      error: `${table} needs the '${SENSITIVE_SCOPE}' scope — a short-lived sensitive session key (Admin → Session Keys)`,
      missingScope: SENSITIVE_SCOPE,
      table,
    };
  }
  return { error: `${table} is not readable on this connection`, table };
}

/**
 * Run one read-only statement.
 *   { db, roDb, caller, sensitive, client, sql, params, maxRows, timeoutMs }
 * → { status: 200, body: { ok, rows, fields, rowCount, truncated, durationMs } }
 *   | { status: 400 | 403, body: { error, … } }
 */
async function run({ db, roDb, caller, sensitive, client, sql, params, maxRows, timeoutMs }) {
  const who = queryLog.callerOf(caller);
  const maySensitive = sensitive === true;
  const started = Date.now();
  const c = client || {};
  const log = (fields) => queryLog.note(LOG_TAG, db, caller, { ip: c.ip, userAgent: c.userAgent, sensitive: maySensitive }, fields);

  if (!sql || typeof sql !== 'string' || !sql.trim()) {
    log({
      sql_text: String(sql || ''), params_json: params,
      status: 'rejected_empty', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: 'Missing sql' } };
  }

  // The request's shape first (lib/sqlGuard): then every check below reads
  // `text` — the statement with its values written in — and `text` is what
  // runs. Never check `sql` and send `sql` + params: the two can differ.
  const form = unsafeForm(sql, params);
  if (form) {
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_unsafe_form', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: form } };
  }
  let text;
  try { text = finalText(sql, params); }
  catch (e) {   // the driver refuses to write some values where they stand
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_unsafe_form', duration_ms: Date.now() - started, error_text: String(e && e.message || e).slice(0, 500),
    });
    return { status: 400, body: { error: 'a parameter cannot be written into the statement where its placeholder stands' } };
  }

  if (!isReadOnlyQuery(text)) {
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_not_readonly', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: 'Read-only required. First keyword must be SELECT / SHOW / DESCRIBE / DESC / EXPLAIN.' } };
  }
  if (hasFileExfilClause(text)) {
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_file_exfil', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: 'INTO OUTFILE / INTO DUMPFILE not allowed' } };
  }
  if (executableComment(text)) {
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_unsafe_form', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: '/*! … */ (a comment the server executes) is not allowed' } };
  }
  // Withheld tables (lib/sqlGuard): SECRET (credentials — no caller, ever; a
  // read-only caller must not escalate to internal-API or ingest authority)
  // and SENSITIVE (content — only for a caller handed `sensitive: true`).
  const denied = deniedTable(text, { sensitive: maySensitive });
  if (denied && denied.tier === 'secret') {
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_secret_table', duration_ms: Date.now() - started,
    });
    return { status: 400, body: { error: `${denied.table} is not readable through this endpoint (use the SU db console)` } };
  }
  if (denied) {
    log({
      sql_text: sql, params_json: params,
      status: 'rejected_sensitive_table', duration_ms: Date.now() - started,
    });
    return { status: 403, body: sensitiveRefusal(who, denied.table) };
  }

  const rowCap  = clamp(maxRows,  1, HARD_MAX_ROWS,    DEFAULT_MAX_ROWS);
  const timeout = clamp(timeoutMs, 1, HARD_MAX_TIMEOUT, DEFAULT_TIMEOUT);

  // A connection's row is written FIRST, and nothing runs without it; a
  // session key's is written beside the answer, as ever (queryLog.begin).
  const entry = await queryLog.begin(LOG_TAG, db, caller, { ip: c.ip, userAgent: c.userAgent, sensitive: maySensitive }, { sql_text: sql, params_json: params });
  if (!entry.ok) return entry.refusal;

  let conn;
  try {
    const pool = roDb();
    // A table a migration just added is granted first (lib/roGrants.js: at most once a minute, bounded, never rejects).
    await require('../../lib/roGrants').reconcileSoon(db, pool);
    conn = await pool.getConnection();
    await require('../../lib/roGrants').freshRights(conn);   // the rights the account has now, not when the connection was opened
    await conn.query('SET SESSION MAX_EXECUTION_TIME = ?', [timeout]);
    const [rows, fields] = await conn.query(text);   // the checked text, no values

    const isArrayResult = Array.isArray(rows);
    const fullRowCount  = isArrayResult ? rows.length : null;
    const truncated     = isArrayResult && fullRowCount > rowCap;
    const payloadRows   = isArrayResult && truncated ? rows.slice(0, rowCap) : rows;

    const fieldMeta = Array.isArray(fields)
      ? fields.map((f) => ({ name: f.name, type: f.columnType }))
      : null;

    const closed = entry.end({
      row_count: fullRowCount, duration_ms: Date.now() - started,
      status: 'success',
    });
    if (closed) await closed;   // a connection's row is closed before its answer; a session key's is not waited for, as ever

    return {
      status: 200,
      body: {
        ok: true,
        rows: payloadRows,
        fields: fieldMeta,
        rowCount: fullRowCount,
        truncated,
        durationMs: Date.now() - started,
      },
    };
  } catch (err) {
    const closed = entry.end({
      duration_ms: Date.now() - started,
      status: 'error', error_text: err.message,
    });
    if (closed) await closed;
    return { status: 400, body: { error: callerText(err), code: err.code || null } };
  } finally {
    if (conn) conn.release();
  }
}

module.exports = { SENSITIVE_SCOPE, LOG_TAG, DEFAULT_MAX_ROWS, HARD_MAX_ROWS, DEFAULT_TIMEOUT, HARD_MAX_TIMEOUT, clamp, callerText, run };
